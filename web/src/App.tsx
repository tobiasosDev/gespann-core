import { useState } from "react";
import { changeLabel, type Me, type ProjectRow, type ReleaseDetail, type RunDetail } from "./api.ts";
import { EmailDialog } from "./components/EmailDialog.tsx";
import { type Section, Sidebar } from "./components/Sidebar.tsx";
import { NotFound, PageState, StaleBanner, Standalone } from "./components/states.tsx";
import { ErrorState, setSupport } from "./components/ui.tsx";
import { focusPage, usePath, useResource, useSearch } from "./live.ts";
import { landing, Lockup, Logo, projectsBusy } from "./nav.tsx";
import { LiteNewProject, NewProject } from "./pages/NewProject.tsx";
import { Project } from "./pages/Project.tsx";
import { Overview } from "./pages/Overview.tsx";
import { Projects } from "./pages/Projects.tsx";
import { Release, Releases } from "./pages/Releases.tsx";
import { Report } from "./pages/Report.tsx";
import { Run } from "./pages/Run.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SignIn } from "./pages/SignIn.tsx";

/** `wide` lets a page use the width of a wide screen (the runs and a run, report beside its proof); forms keep a readable width. */
function Shell({ me, section, projects, failed, retry, wide, title, children }: { me: Me; section: Section; projects: ProjectRow[] | null; failed: boolean; retry: () => void; wide?: boolean; title: string; children: React.ReactNode }) {
  return (
    <div className="min-h-screen">
      <title>{title}</title>
      {/* First Tab stop: past the sidebar's links straight to the page. */}
      <a
        href="#main"
        className="skip-link rounded-md border border-border bg-card px-3 py-2 text-body font-medium shadow-lg"
        onClick={(e) => {
          e.preventDefault();
          focusPage();
        }}
      >
        Skip to content
      </a>
      <Sidebar me={me} section={section} projects={projects} failed={failed} retry={retry} />
      <main id="main" className="px-4 py-6 outline-none md:px-8 lg:ml-62">
        <div className={wide ? "mx-auto max-w-[1680px]" : "mx-auto max-w-5xl"}>
          <StaleBanner />
          {children}
        </div>
      </main>
    </div>
  );
}

/**
 * "Runs · acme/shop · gespann": the page first, so tabs tell pages apart. A screen reader hears the new page
 * through its heading, which takes focus after every move (live.ts focusPage), so the title is not announced too.
 */
function pageTitle(...parts: (string | null | undefined)[]): string {
  return [...parts.filter(Boolean), "gespann"].join(" · ");
}

const TAB_TITLE = { runs: "Runs", setup: "Setup", releases: "Release notes", report: "Weekly report" } as const;
/** Every address that shows nothing has this one title, whatever it pointed at. */
const NOT_FOUND = pageTitle("Not found");

function Signed({ me, path }: { me: Me; path: string }) {
  const [askEmail, setAskEmail] = useState(!!me.askEmail);
  const search = useSearch();
  const { data, error, reload } = useResource<{ projects: ProjectRow[] }>("/projects", projectsBusy);
  const projects = data?.projects ?? null;
  // The run page and the sidebar share this request; the sidebar only needs the run's project.
  const runId = path.match(/^\/runs\/(\d+)$/)?.[1];
  const { data: run, status: runStatus } = useResource<RunDetail>(runId ? `/runs/${runId}` : null);
  const runProject = run?.project.id ?? null;
  const releaseId = path.match(/^\/releases\/(\d+)$/)?.[1];
  const { data: release, status: releaseStatus } = useResource<ReleaseDetail>(releaseId ? `/releases/${releaseId}` : null);
  const releaseProject = release?.project.id ?? null;
  const repoOf = (id: number) => projects?.find((p) => p.id === id)?.repo;
  // The projects list is loaded and has no project with this id: the address shows nothing.
  const unknown = (id: number) => !!projects && !projects.some((p) => p.id === id);

  let m: RegExpMatchArray | null;
  let section: Section = { kind: "projects" };
  let page: React.ReactNode;
  let title = pageTitle("Projects");
  if (path === "/projects/new") {
    section = { kind: "new" };
    title = pageTitle("Add project");
    page = me.lite ? <LiteNewProject /> : <NewProject installUrl={me.installUrl} />;
  } else if ((m = path.match(/^\/projects\/(\d+)(?:\/(runs|setup))?$/))) {
    const id = Number(m[1]);
    const known = projects?.find((p) => p.id === id);
    const tab = (m[2] as "runs" | "setup" | undefined) ?? (known ? landing(known) : null);
    section = { kind: "project", id, tab };
    page = tab ? <Project key={id} id={id} tab={tab} onChange={reload} /> : <PageState path="/projects" what="the project" />;
    if (!tab && unknown(id)) page = <NotFound />;
    title = unknown(id) ? NOT_FOUND : pageTitle(tab ? TAB_TITLE[tab] : null, known?.repo);
  } else if ((m = path.match(/^\/projects\/(\d+)\/releases$/))) {
    const id = Number(m[1]);
    section = { kind: "project", id, tab: "releases" };
    page = <Releases key={id} id={id} />;
    title = unknown(id) ? NOT_FOUND : pageTitle(TAB_TITLE.releases, repoOf(id));
  } else if ((m = path.match(/^\/projects\/(\d+)\/report$/))) {
    const id = Number(m[1]);
    section = { kind: "project", id, tab: "report" };
    page = <Report key={id} id={id} week={new URLSearchParams(search).get("week")} />;
    title = unknown(id) ? NOT_FOUND : pageTitle(TAB_TITLE.report, repoOf(id));
  } else if ((m = path.match(/^\/releases\/(\d+)$/))) {
    section = releaseProject ? { kind: "project", id: releaseProject, tab: "releases" } : { kind: "projects" };
    page = <Release key={m[1]} id={Number(m[1])} />;
    title = releaseStatus === 404 ? NOT_FOUND : pageTitle(release?.content.title || "Release notes", release?.project.repo);
  } else if ((m = path.match(/^\/runs\/(\d+)$/))) {
    section = runProject ? { kind: "project", id: runProject, tab: "runs" } : { kind: "projects" };
    page = <Run key={m[1]} id={Number(m[1])} />;
    title = runStatus === 404 ? NOT_FOUND : pageTitle(run ? [changeLabel(run), run.title].filter(Boolean).join(" ") : `Run ${m[1]}`, run?.project.repo);
  } else if (path === "/overview") {
    section = { kind: "overview" };
    page = <Overview weeks={new URLSearchParams(search).get("weeks")} />;
    title = pageTitle("Overview");
  } else if (path === "/settings") {
    section = { kind: "settings" };
    page = <SettingsPage />;
    title = pageTitle("Settings");
  } else if (path === "/" || path === "/projects") page = <Projects />;
  else {
    page = <NotFound />;
    title = NOT_FOUND;
  }
  return (
    <Shell me={me} section={section} projects={projects} failed={!data && error !== null} retry={() => void reload()} title={title} wide={(path.startsWith("/projects/") && section.kind === "project" && section.tab === "runs") || path.startsWith("/runs/")}>
      {page}
      {askEmail && <EmailDialog onDone={() => setAskEmail(false)} />}
    </Shell>
  );
}

/** Before the app knows who is signed in: the mark, after 300 ms, so a fast answer shows nothing in between. */
function Starting() {
  return (
    <Standalone>
      <title>gespann</title>
      <div role="status" className="ui-appear-late flex flex-col items-center gap-3 text-muted-foreground">
        <Logo className="size-8 animate-pulse motion-reduce:animate-none" />
        <span className="sr-only">Loading gespann…</span>
      </div>
    </Standalone>
  );
}

/**
 * `/api/me` did not answer. That is an outage, never a sign-out: a signed-out user gets a normal answer with no user.
 * The request retries by itself (live.ts) and the page turns into the app once it answers.
 */
function Unreachable({ error, status, retry }: { error: string; status: number | null; retry: () => Promise<void> }) {
  return (
    <Standalone>
      <title>Not reachable · gespann</title>
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center">
          <Lockup />
        </div>
        <ErrorState page status={status} detail={error} title={status === 0 ? undefined : "gespann is not answering"} onRetry={retry} />
      </div>
    </Standalone>
  );
}

export function App() {
  const path = usePath();
  const { data: me, error, status, reload } = useResource<Me>("/me");
  // Before any page renders: their error states offer this address.
  setSupport(me?.support);
  if (!me && error !== null) return <Unreachable error={error} status={status} retry={reload} />;
  if (!me) return <Starting />;
  if (!me.user) return <SignIn me={me} />;
  return <Signed me={me} path={path} />;
}

