import { GitPullRequest, Plus, Search } from "lucide-react";
import { useState } from "react";
import { ago, changeLabel, type Me, type ProjectRow } from "../api.ts";
import { FirstRun } from "../components/FirstRun.tsx";
import { Button, Card, EmptyState, ErrorState, Input, Loading, Mono, PageHeader, Select, Toolbar } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { landing, Link, projectsBusy, ProjectStatus, RunStatus } from "../nav.tsx";
import { blocks, LABEL, owner, type Sort, STANDING, type Standing, standing } from "../projects.ts";

// One grid for the whole list: every row is a subgrid, so PR, verdict and time line up in the same column
// from the first row to the last. Phones: the repo takes its own line, PR, verdict and time sit below it.
const row = "col-span-full grid grid-cols-subgrid items-center gap-y-1.5 px-4";

/** Below this many projects everything fits on one screen, and search and sort would only be in the way. */
const TOOLS_FROM = 6;

export function Projects() {
  const { data, error, status, reload } = useResource<{ projects: ProjectRow[] }>("/projects", projectsBusy);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<Standing | null>(null);
  const [sort, setSort] = useState<Sort>("attention");
  const lite = !!useResource<Me>("/me").data?.lite;
  const all = data?.projects ?? [];
  const firstRun = !!data && !lite && !all.some((p) => p.last);
  const search = q.trim().toLowerCase();
  const found = all.filter((p) => !search || p.repo.toLowerCase().includes(search));
  const count = (s: Standing) => found.filter((p) => standing(p) === s).length;
  const shown = found.filter((p) => !only || standing(p) === only);
  const owners = [...new Set(all.map((p) => owner(p.repo)))].sort((a, b) => a.localeCompare(b));
  const list = blocks(shown, sort, owners);
  const clear = () => {
    setQ("");
    setOnly(null);
  };

  return (
    <>
      <PageHeader
        title="Projects"
        meta="Every pull request is tested in a copy of your app."
        actions={
          // While the first steps show, their one next action is the primary button, not this one.
          <Button variant={firstRun ? "outline" : "default"} onClick={() => navigate("/projects/new")}>
            <Plus className="size-4" /> Add project
          </Button>
        }
      />
      {/* A refresh that fails while the list is on screen keeps the list; the banner above the page says so (StaleBanner). */}
      {/* Until the first run, the way there comes first. Lite has its own: a project appears on the agent's first verify call. */}
      {firstRun && <FirstRun projects={all} onChange={reload} />}
      {all.length >= TOOLS_FROM && (
        <div className="mb-3 flex flex-col gap-3">
          <Toolbar>
            <div role="search" className="relative min-w-0 flex-1 basis-48">
              <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a repository" aria-label="Find a repository" className="pl-8" />
            </div>
            <Select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Order" wrapperClassName="w-auto grow sm:grow-0">
              <option value="attention">Needs a look first</option>
              <option value="recent">Tested most recently</option>
              <option value="name">A to Z</option>
            </Select>
          </Toolbar>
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
      {!data && error && <ErrorState status={status} detail={error} what="the projects" onRetry={reload} />}
      {/* With no project yet, the steps above are the page; an empty card under them would only repeat it. */}
      <Card className={(!data && error) || (data && !lite && all.length === 0) ? "hidden" : undefined}>
        {!data && !error && <Loading lines={6} label="Loading projects" className="p-4" />}
        {data && all.length === 0 && <EmptyState title="No projects yet">Ask your coding agent to verify a branch, and its repository appears here.</EmptyState>}
        {data && all.length > 0 && shown.length === 0 && (
          <EmptyState
            title={`No ${only ? `project that is “${LABEL[only].toLowerCase()}”` : "repository"}${search ? ` matches “${q.trim()}”` : ""}`}
            action={
              <Button variant="outline" onClick={clear}>
                Show all projects
              </Button>
            }
          />
        )}
        {shown.length > 0 && (
          <div className="grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-4 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] sm:gap-x-6">
            <div className={`${row} hidden border-b border-border py-2 text-small font-medium text-muted-foreground sm:grid`}>
              <span>Repository</span>
              <span>Last PR</span>
              <span>Verdict</span>
              <span className="text-right">Tested</span>
            </div>
            {list.map((b) => (
              <div key={b.key} role="group" aria-label={b.title ?? undefined} className="col-span-full grid grid-cols-subgrid border-b border-border last:border-0">
                {b.title && (
                  <h2 className="col-span-full border-b border-border bg-muted/40 px-4 pt-3 pb-1.5 text-small font-semibold wrap-anywhere text-foreground/80">
                    {b.key === "attention" && <span aria-hidden="true" className="mr-2 inline-block size-2 rounded-full bg-bad" />}
                    {b.title} <span className="ml-1 font-normal text-muted-foreground tabular-nums">{b.projects.length}</span>
                  </h2>
                )}
                {b.projects.map((p) => (
                  <Link key={p.id} to={`/projects/${p.id}/${landing(p)}`} title={p.repo} className={`${row} border-b border-border py-3 last:border-0 hover:bg-accent`}>
                    {/* A long name wraps instead of pushing the row wider than a phone. */}
                    <span className="col-span-full flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:col-span-1">
                      <span className="min-w-0 font-medium wrap-anywhere">{b.owner ? p.repo.slice(b.owner.length + 1) : p.repo}</span>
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
