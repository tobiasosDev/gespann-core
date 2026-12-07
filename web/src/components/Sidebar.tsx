import { BookOpen, ChartColumn, ChartNoAxesCombined, Check, ChevronRight, ChevronsUpDown, Eye, History, LayoutList, Link2, LogOut, Megaphone, Menu, Minus, Plus, Search, Settings, Wrench, X, LifeBuoy } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { api, type Attention, type Me, type ProjectRow } from "../api.ts";
import { popLayer, pushLayer, useLayerOpen, usePath } from "../live.ts";
import { landing, Link, Lockup, Logo } from "../nav.tsx";
import { owner } from "../projects.ts";
import { openSwitcher, setSwitcherEnabled, SHORTCUT, SHORTCUT_ARIA, SWITCHER_FROM, useSwitcherOpen, visitProject } from "../switcher.ts";
import { KIND_TONE, KIND_WORD, NeedsALook, useAttention } from "./NeedsALook.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";
import { ThemeSwitch } from "./ThemeSwitch.tsx";
import { Artwork, Button, cn, Drawer, Loading } from "./ui.tsx";

function logout(): void {
  void api("/logout", {}).then(() => {
    location.href = "/";
  }).catch(reportError);
}

type Tone = "bad" | "warn" | "info" | "muted";

/** A project's dot: only when something is not as usual (needs a look, running, not testing). */
function projectDot(p: ProjectRow, attention: Attention | null): { tone: Tone; label: string; pulse?: boolean } | null {
  const a = attention?.projects[p.id];
  if (a) return { tone: KIND_TONE[a.worst], label: `${KIND_WORD[a.worst]}${a.count > 1 ? `, ${a.count} need a look` : ""}` };
  if (p.setup === "running" || p.setup === "queued") return { tone: "info", label: "Preparing", pulse: true };
  if (p.last?.status === "running") return { tone: "info", label: "Running", pulse: true };
  if (!p.active) return { tone: "muted", label: p.setup === "ready" ? "Paused" : "Not set up" };
  return null;
}

/**
 * A project's mark differs by shape, not only by colour (web/DESIGN.md): a cross (failed), a bar (blocked),
 * a ring around a dot (waiting, preparing, running), an empty ring (could not test, paused, not set up).
 */
function Dot({ p, attention }: { p: ProjectRow; attention: Attention | null }) {
  const d = projectDot(p, attention);
  if (!d) return null;
  const mark = { role: "img", "aria-label": d.label, title: d.label } as const;
  if (d.tone === "bad") return <X className="size-2.5 shrink-0 text-bad" strokeWidth={4} {...mark} />;
  if (d.tone === "warn") return <Minus className="size-2.5 shrink-0 text-warn" strokeWidth={4} {...mark} />;
  if (d.tone === "info")
    return (
      <span className="grid size-2.5 shrink-0 place-items-center rounded-full border border-info" {...mark}>
        <span className={cn("size-1 rounded-full bg-info", d.pulse && "animate-pulse motion-reduce:animate-none")} />
      </span>
    );
  return <span className="size-2 shrink-0 rounded-full border border-muted-foreground" {...mark} />;
}

/** Rows are 44 px high in the phone's drawer and 36 px in the desktop sidebar. */
const ROW = "relative flex h-11 w-full items-center gap-2.5 rounded-md px-2 text-left text-body transition-colors lg:h-9";

function rowClass(active?: boolean) {
  return cn(ROW, active ? "ui-current bg-primary font-medium text-primary-foreground" : "text-foreground hover:bg-accent");
}

/** One row in the sidebar. The page that is open is filled in indigo and carries the bar of `ui-current`. */
function Item({ to, active, icon, children, trailing, external, server }: { to: string; active?: boolean; icon?: ReactNode; children: ReactNode; trailing?: ReactNode; external?: boolean; server?: boolean }) {
  const cls = rowClass(active);
  const inner = (
    <>
      {icon && <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {trailing}
    </>
  );
  if (external)
    return (
      <a href={to} target="_blank" rel="noreferrer" className={cls}>
        {inner}
      </a>
    );
  // A page the server serves itself (a server module's), so a full page load, not a client route.
  if (server)
    return (
      <a href={to} className={cls}>
        {inner}
      </a>
    );
  return (
    <Link to={to} className={cls} aria-current={active ? "page" : undefined}>
      {inner}
    </Link>
  );
}

function SetupMark({ p }: { p: ProjectRow }) {
  if (p.setup === "ready" && p.active) return <Check className="size-3.5 text-ok" aria-label="done" />;
  if (p.setup === "failed") return <X className="size-3 shrink-0 text-bad" strokeWidth={3.5} role="img" aria-label="setup failed" />;
  return <Minus className="size-3 shrink-0 text-warn" strokeWidth={3.5} role="img" aria-label="needs attention" />;
}

export type Section = { kind: "projects" } | { kind: "overview" } | { kind: "new" } | { kind: "settings" } | { kind: "project"; id: number; tab: "runs" | "setup" | "releases" | "report" | null };

type Tab = Extract<Section, { kind: "project" }>["tab"];

/** A project's four pages. */
function Pages({ p, tab, nested }: { p: ProjectRow; tab: Tab; nested?: boolean }) {
  return (
    <div className={cn("space-y-0.5", nested && "mt-0.5 mb-1.5 ml-4.5 border-l border-border pl-1.5")}>
      <Item to={`/projects/${p.id}/runs`} active={tab === "runs"} icon={<History className="size-3.5" />}>
        Runs
      </Item>
      <Item to={`/projects/${p.id}/setup`} active={tab === "setup"} icon={<Wrench className="size-3.5" />} trailing={<SetupMark p={p} />}>
        Setup
      </Item>
      <Item to={`/projects/${p.id}/report`} active={tab === "report"} icon={<ChartColumn className="size-3.5" />}>
        Weekly report
      </Item>
      <Item to={`/projects/${p.id}/releases`} active={tab === "releases"} icon={<Megaphone className="size-3.5" />}>
        Release notes
      </Item>
    </div>
  );
}

function AddProject({ active }: { active: boolean }) {
  return (
    <Link to="/projects/new" className={cn("ui-hit relative flex size-7 items-center justify-center rounded-md hover:bg-accent", active ? "text-foreground" : "text-muted-foreground hover:text-foreground")} aria-label="Add project" title="Add project">
      <Plus className="size-4" />
    </Link>
  );
}

function Heading({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-1 flex min-h-7 items-center justify-between gap-2 pl-2">
      {children}
      {action}
    </div>
  );
}

interface Props {
  me: Me;
  section: Section;
  projects: ProjectRow[] | null;
  /** The projects could not be loaded, and nothing is on screen. */
  failed: boolean;
  retry: () => void;
}

/**
 * The project area at the top of the sidebar. It grows with the user: one project shows its pages and
 * nothing else; up to a dozen show as a list that folds each project's pages in and out, in a block per
 * GitHub owner when there is more than one; from `SWITCHER_FROM` on, a switcher with search replaces the list.
 */
function ProjectsArea({ section, projects, failed, retry, attention }: Props & { attention: Attention | null }) {
  const current = section.kind === "project" ? section.id : null;
  const tab = section.kind === "project" ? section.tab : null;
  // A project row only folds its pages in and out; it never navigates, so the drawer stays open.
  // The project of the open page is unfolded on every arrival, also on another page of the same project.
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set(current === null ? [] : [current]));
  const arrival = `${usePath()} ${current}`;
  const [arrived, setArrived] = useState(arrival);
  if (arrived !== arrival) {
    setArrived(arrival);
    if (current !== null && !unfolded.has(current)) setUnfolded(new Set(unfolded).add(current));
  }
  const toggle = (id: number) =>
    setUnfolded((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  if (!projects && failed)
    return (
      <div className="space-y-1 px-2 text-small text-muted-foreground">
        <p>Could not load your projects.</p>
        <Button variant="ghost" size="sm" className="-ml-3 text-foreground" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  if (!projects) return <Loading lines={4} label="Loading projects" className="px-2 pt-2" />;

  if (projects.length === 0)
    return (
      <div>
        <Heading action={<AddProject active={section.kind === "new"} />}>
          <span className="text-small font-medium text-muted-foreground">Projects</span>
        </Heading>
        <Link to="/projects/new" className="block rounded-md px-2 py-2 text-body text-foreground underline-offset-4 hover:underline">
          Add your first repository
        </Link>
      </div>
    );

  if (projects.length === 1) {
    const p = projects[0] as ProjectRow;
    return (
      <div>
        <Heading action={<AddProject active={section.kind === "new"} />}>
          <Link to={`/projects/${p.id}/${landing(p)}`} className="min-w-0 flex-1 py-0.5" title={p.repo}>
            <span className="block truncate text-small text-muted-foreground">{owner(p.repo)}</span>
            <span className="block truncate font-semibold text-foreground">{p.repo.slice(p.repo.indexOf("/") + 1)}</span>
          </Link>
        </Heading>
        <Pages p={p} tab={current === p.id ? tab : null} />
      </div>
    );
  }

  if (projects.length >= SWITCHER_FROM) {
    const p = projects.find((x) => x.id === current);
    return (
      <div className="space-y-2">
        {/* No fixed height: two lines set it (about 58 px), and never less than 44 px. */}
        <Button
          variant="ghost"
          size={null}
          className="min-h-11 w-full justify-start gap-2.5 border border-border bg-muted px-2.5 py-2.5 text-left leading-snug font-normal hover:bg-accent"
          aria-haspopup="dialog"
          aria-keyshortcuts={SHORTCUT_ARIA}
          aria-label={p ? `Switch project. Open now: ${p.repo}` : "Find a project"}
          title={`Switch project (${SHORTCUT})`}
          onClick={openSwitcher}
        >
          {p ? (
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{p.repo.slice(p.repo.indexOf("/") + 1)}</span>
              <span className="block truncate text-small text-muted-foreground">{owner(p.repo)}</span>
            </span>
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-2 text-muted-foreground">
              <Search className="size-4 shrink-0" aria-hidden="true" />
              Find a project
            </span>
          )}
          <kbd className="shrink-0 font-sans text-small text-muted-foreground">{SHORTCUT}</kbd>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Button>
        {p && <Pages p={p} tab={tab} />}
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <Item to="/projects" active={section.kind === "projects"} icon={<LayoutList className="size-3.5" />}>
              All {projects.length} projects
            </Item>
          </div>
          <AddProject active={section.kind === "new"} />
        </div>
      </div>
    );
  }

  const owners = [...new Set(projects.map((p) => owner(p.repo)))].sort();
  const blocks = owners.length > 1 ? owners.map((o) => ({ owner: o as string | null, list: projects.filter((p) => owner(p.repo) === o) })) : [{ owner: null, list: projects }];
  return (
    <div>
      <Heading action={<AddProject active={section.kind === "new"} />}>
        <Link
          to="/projects"
          className={cn("relative -ml-2 flex h-11 items-center rounded-md px-2 text-small font-medium text-foreground hover:bg-accent lg:h-7", section.kind === "projects" && "ui-current bg-accent")}
          aria-current={section.kind === "projects" ? "page" : undefined}
        >
          Projects
        </Link>
      </Heading>
      {blocks.map((b) => (
        <div key={b.owner ?? "all"} className={cn(b.owner !== null && "mt-2 first:mt-0")} role={b.owner !== null ? "group" : undefined} aria-label={b.owner ?? undefined}>
          {b.owner !== null && (
            <p className="truncate pt-1.5 pr-2 pb-0.5 pl-8 text-small text-muted-foreground" title={b.owner} aria-hidden="true">
              {b.owner || "Local"}
            </p>
          )}
          <ul className="space-y-0.5">
            {b.list.map((p) => {
              const here = p.id === current;
              const open = unfolded.has(p.id);
              const name = p.repo.slice(p.repo.indexOf("/") + 1);
              return (
                <li key={p.id}>
                  <Button
                    variant="ghost"
                    size={null}
                    className={cn(ROW, "justify-start px-2 font-normal", here && "ui-selected")}
                    aria-expanded={open}
                    title={p.repo}
                    // The mark inside a button is not read out on its own: its word joins the button's name.
                    aria-label={[p.repo, here && "open now", projectDot(p, attention)?.label].filter(Boolean).join(", ")}
                    onClick={() => toggle(p.id)}
                  >
                    <ChevronRight className={cn("size-3.5 shrink-0 opacity-60 transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden="true" />
                    <span className={cn("min-w-0 flex-1 truncate", here && "font-semibold")}>{name}</span>
                    <Dot p={p} attention={attention} />
                  </Button>
                  {open && <Pages p={p} tab={here ? tab : null} nested />}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Footer({ me, section }: { me: Me; section: Section }) {
  return (
    <div className="space-y-0.5 border-t border-border pt-3">
      <Item to="/settings" active={section.kind === "settings"} icon={<Settings className="size-4" />}>
        Settings
      </Item>
      {me.links?.map((l) => (
        <Item key={l.href} to={l.href} server icon={<Link2 className="size-4" />}>
          {l.label}
        </Item>
      ))}
      <Item to="https://github.com/tobiasosDev/gespann-core" external icon={<BookOpen className="size-4" />}>
        Docs
      </Item>
      {me.support && (
        <Item to={`mailto:${me.support}`} server icon={<LifeBuoy className="size-4" />}>
          Email support
        </Item>
      )}
      <div className="flex items-center justify-between gap-2 px-2 pt-2 pb-1">
        <span className="text-small text-muted-foreground">Theme</span>
        <ThemeSwitch />
      </div>
      {me.user && (
        <div className="flex items-center gap-2.5 px-2 pt-2">
          {me.user.avatar ? <Artwork src={me.user.avatar} alt="" className="size-5 rounded-full" /> : <span className="size-5 rounded-full bg-muted" />}
          <span className="min-w-0 flex-1 truncate font-mono text-small text-muted-foreground" title={me.user.login}>
            {me.user.login}
          </span>
          {/* Lite has one local user and no sign-in, so there is nothing to sign out of. */}
          {!me.lite && (
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" title="Sign out" aria-label="Sign out" onClick={logout}>
              <LogOut className="size-3.5" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function Sidebar(props: Props) {
  const { section, projects } = props;
  const current = section.kind === "project" ? section.id : null;
  const count = projects?.length ?? 0;
  // The shortcut opens the switcher from two projects on: with one there is nothing to switch to.
  setSwitcherEnabled(count >= 2);
  const [visited, setVisited] = useState<number | null>(null);
  if (current !== null && visited !== current) {
    setVisited(current);
    visitProject(current);
  }
  const switcher = useSwitcherOpen();
  const { data: attention, error, reload } = useAttention(count > 0);
  const id = useId();
  // `backed`: opened with a history entry (below lg), so the browser's Back closes it and the page stays.
  const [opened, setOpened] = useState<null | { which: "nav" | "attention"; backed: boolean }>(null);
  const backedOpen = useLayerOpen("drawer");
  const drawer = opened && (!opened.backed || backedOpen) ? opened.which : null;
  const openDrawer = (which: "nav" | "attention") => setOpened({ which, backed: pushLayer("drawer") });
  const closeDrawer = () => {
    setOpened(null);
    popLayer("drawer");
  };
  // The drawer closes on every move to another page, not when a project folds open.
  const key = JSON.stringify(section);
  const [shown, setShown] = useState(key);
  if (shown !== key) {
    setShown(key);
    setOpened(null);
  }

  const nav = (place: "side" | "drawer") => (
    <nav className="flex h-full flex-col gap-4 py-4" aria-label="Main">
      <Link to="/projects" className="mx-3 flex h-11 items-center self-start px-2 lg:h-8" aria-label="gespann, all projects">
        <Lockup />
      </Link>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3">
        <div className="pb-3">
          <Item to="/overview" active={section.kind === "overview"} icon={<ChartNoAxesCombined className="size-4" />}>
            Overview
          </Item>
        </div>
        <div className="pb-4">
          <ProjectsArea {...props} attention={attention} />
        </div>
        {count > 0 && <NeedsALook data={attention} error={error} retry={() => void reload()} headingId={`${id}-${place}-look`} />}
      </div>
      <div className="px-3">
        <Footer me={props.me} section={section} />
      </div>
    </nav>
  );

  const p = projects?.find((x) => x.id === current);
  const total = attention?.total ?? 0;
  return (
    <>
      <aside aria-label="Sidebar" className="night fixed inset-y-0 left-0 z-20 hidden w-62 border-r border-border lg:block">{nav("side")}</aside>
      <header className="sticky top-0 z-20 flex h-14 items-center gap-1 border-b border-border bg-background/85 px-2 backdrop-blur lg:hidden">
        <Button variant="ghost" size="icon-touch" aria-label="Open navigation" aria-expanded={drawer !== null} onClick={() => openDrawer("nav")}>
          <Menu className="size-5" />
        </Button>
        {count >= 2 ? (
          <>
            <Link to="/projects" className="flex size-11 shrink-0 items-center justify-center" aria-label="gespann, all projects">
              <Logo />
            </Link>
            <Button variant="ghost" size="touch" className="min-w-0 flex-1 justify-start gap-1.5 px-2" aria-haspopup="dialog" aria-label={p ? `Switch project. Open now: ${p.repo}` : "Find a project"} onClick={openSwitcher}>
              <span className="min-w-0 truncate">{p ? p.repo.slice(p.repo.indexOf("/") + 1) : "Find a project"}</span>
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </>
        ) : (
          <Link to="/projects" className="flex h-11 min-w-0 flex-1 items-center px-1" aria-label="gespann, all projects">
            <Lockup />
          </Link>
        )}
        {count > 0 && (
          <Button variant="ghost" size="touch" className="shrink-0 gap-1.5 px-3" aria-label={total ? `Needs a look: ${total}` : "Needs a look: nothing right now"} onClick={() => openDrawer("attention")}>
            <Eye className="size-5" aria-hidden="true" />
            <span className="hidden text-small text-muted-foreground sm:inline">Needs a look</span>
            {total > 0 && <span className="tabular-nums">{total}</span>}
          </Button>
        )}
      </header>
      {drawer && (
        <Drawer label="Navigation" className="night" focus={drawer === "attention" ? `${id}-drawer-look-jump` : undefined} onClose={closeDrawer}>
          {nav("drawer")}
        </Drawer>
      )}
      {switcher && projects && count >= 2 && <ProjectSwitcher projects={projects} current={current} attention={attention} />}
    </>
  );
}
