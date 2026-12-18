import { canRun } from "../api.ts";
import { Check, CircleAlert, ExternalLink, Loader2, Play, Sparkles, Wrench, X } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { ago, api, attempt, type ProjectDetail } from "../api.ts";
import { AccessCard } from "../components/Access.tsx";
import { KitsCard } from "../components/Kits.tsx";
import { WebhookCard } from "../components/Webhook.tsx";
import { PrRuns, RunsPanel } from "../components/PrRuns.tsx";
import { ScreenSizes } from "../components/ScreenSizes.tsx";
import { ShotList } from "../components/Shots.tsx";
import { branchesSummary, TargetBranches } from "../components/TargetBranches.tsx";
import { PageState } from "../components/states.tsx";
import { Button, Card, CardHeader, cn, Field, Fold, Input, LinkButton, Log, Mono, Notice, Segmented, Switch, Textarea, toneClass, Checkbox } from "../components/ui.tsx";
import { navigate, useHash, useResource } from "../live.ts";
import { JobStatus, ProjectStatus } from "../nav.tsx";

type StepState = "done" | "running" | "failed" | "todo";

/** The step's state in words, for screen readers: the mark beside the title says it by shape. */
const STEP_WORD: Record<StepState, string> = { done: "done", running: "in progress", failed: "failed", todo: "to do" };

/** The step's number while it is open; a tick, a spinner or a cross once it has a state. Shape and colour both carry it. */
function StepMark({ n, state }: { n: number; state: StepState }) {
  return (
    <span aria-hidden="true" className={cn("grid size-7 shrink-0 place-items-center rounded-full border text-small font-semibold tabular-nums", state === "done" ? toneClass.ok : state === "running" ? toneClass.info : state === "failed" ? toneClass.bad : "border-border bg-card text-muted-foreground")}>
      {state === "done" ? <Check className="size-3.5" strokeWidth={3} /> : state === "running" ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : state === "failed" ? <X className="size-3.5" strokeWidth={3} /> : n}
    </span>
  );
}

/**
 * The ref of the step a link points to. Module-level, so React calls it when the step shows or the link starts
 * pointing at it, not on every render: a poll or an action must not pull the page back to the step.
 */
const land = (el: HTMLElement | null) => el?.scrollIntoView({ block: "start" });

/** One step of the setup: its mark, title and where it stands, the step's one action on the right, details below. */
function Step({ n, title, state, summary, action, children, id }: { n: number; title: string; state: StepState; summary: ReactNode; action?: ReactNode; children?: ReactNode; id?: string }) {
  // A link to this step (a run page's "Fix the test copy" leads to #environment) lands on it once the page shows.
  const hash = useHash();
  return (
    <div id={id} ref={id && hash === id ? land : undefined} className="scroll-mt-16 border-b border-border px-4 py-4 last:border-0 md:scroll-mt-4">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
        <StepMark n={n} state={state} />
        <div className="min-w-0 flex-1 basis-52 pt-0.5">
          <h3 className="text-body font-semibold">
            {title}
            <span className="sr-only"> (step {n}, {STEP_WORD[state]})</span>
          </h3>
          <div className="mt-0.5 text-body break-words text-muted-foreground">{summary}</div>
        </div>
        {/* Phones: the action moves under the text, lined up with it. */}
        {action && <div className="flex w-full flex-wrap items-center gap-2 pl-10 sm:w-auto sm:pl-0">{action}</div>}
      </div>
      {children && <div className="mt-3 min-w-0 space-y-3 sm:pl-10">{children}</div>}
    </div>
  );
}

/** A setting whose picker stays folded until asked for: its title and current choice show, the picker opens below. */
function Disclosure({ title, summary, label, children }: { title: string; summary: ReactNode; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="border-b border-border px-4 py-4 last:border-0">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="text-body font-medium">{title}</h3>
          <p className="mt-0.5 text-small break-words text-muted-foreground">{summary}</p>
        </div>
        <Button size="sm" variant="outline" aria-expanded={open} aria-controls={id} aria-label={`${open ? "Close" : label} ${title.toLowerCase()}`} onClick={() => setOpen(!open)}>
          {open ? "Close" : label}
        </Button>
      </div>
      <div id={id} hidden={!open} className="mt-3">
        {children}
      </div>
    </div>
  );
}

/** A setting that is on or off and applies at once; what it does in detail shows while it is on. */
function Toggle({ label, summary, on, disabled, onChange, children }: { label: string; summary: ReactNode; on: boolean; disabled: boolean; onChange: (on: boolean) => void; children?: ReactNode }) {
  return (
    <div className="border-b border-border px-4 py-4 last:border-0">
      <Switch label={label} description={summary} checked={on} disabled={disabled} onChange={onChange} />
      {on && children && <p className="mt-2 max-w-prose text-small text-muted-foreground">{children}</p>}
    </div>
  );
}

type Tone = "info" | "ok" | "bad";

/**
 * The top of the setup page: where the project stands in one line and the one step that moves it on, from
 * "connect a tester" to the first pull request. It reads `active` as it is, so it fits whether testing starts
 * on its own after the setup or waits for Start. At most one filled button on the page, and it is here or on
 * the step that is next.
 */
function SetupStatus({ setup, agent, own, manage, active, tested, local, busy, onStart, onRuns }: { setup: StepState; agent: boolean; own: boolean; manage: boolean; active: boolean; tested: boolean; local: boolean; busy: boolean; onStart: () => void; onRuns: () => void }) {
  let tone: Tone = "info";
  let title: string;
  let text: string;
  let action: ReactNode = null;
  if (!agent) {
    title = own ? "Connect a tester" : "Waiting for a tester";
    text = own ? "Next: connect a tester in Settings. The environment is set up as soon as one is connected." : "Waiting for the project owner to connect a tester.";
    if (own)
      action = (
        <Button size="sm" onClick={() => navigate("/settings")}>
          Connect in Settings
        </Button>
      );
  } else if (setup === "running") {
    title = "Building a copy of your app";
    text = "The tester is building a copy of your app. This can take up to an hour; you can leave this page.";
    action = (
      <LinkButton size="sm" variant="outline" href="#environment">
        Show the setup log
      </LinkButton>
    );
  } else if (setup === "failed") {
    tone = "bad";
    title = "The setup failed";
    text = "The copy of your app did not come up. Environment shows what broke and what to change.";
    action = (
      <LinkButton size="sm" variant="outline" href="#environment">
        See what broke
      </LinkButton>
    );
  } else if (setup === "todo") {
    title = "Prepare the environment";
    text = local ? "The first verify call of your coding agent prepares it, or Prepare it now under Environment." : "Next: Prepare the environment below.";
  } else if (local) {
    tone = "ok";
    title = "Ready";
    text = "Every verify call of your coding agent tests its branch in the copy.";
  } else if (!active && manage) {
    tone = "ok";
    title = "Ready to test";
    text = "The environment is ready. Start testing, and every new pull request gets a verdict.";
    action = (
      <Button size="sm" disabled={busy} onClick={onStart}>
        Start testing pull requests
      </Button>
    );
  } else if (!active) {
    title = "Testing is paused";
    text = "The environment is ready, but new pull requests are not tested until a maintainer starts testing.";
  } else if (!tested) {
    tone = "ok";
    title = "Ready for the first pull request";
    text = "Open or update a pull request; its verdict lands on the pull request and under Runs, usually within a few minutes.";
    action = (
      <Button size="sm" variant="outline" onClick={onRuns}>
        Test an open pull request
      </Button>
    );
  } else {
    tone = "ok";
    title = "Testing pull requests";
    text = "Every matching pull request gets a verdict on GitHub and under Runs.";
  }
  const Icon = tone === "bad" ? X : tone === "ok" ? Check : setup === "running" && agent ? Loader2 : CircleAlert;
  return (
    <Card className={cn("mb-6", tone === "bad" ? "border-bad/40" : tone === "ok" ? "border-ok/40" : "border-info/40")} role="status">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3 p-4">
        <span aria-hidden="true" className={cn("grid size-9 shrink-0 place-items-center rounded-full border", toneClass[tone])}>
          <Icon className={cn("size-4", Icon === Loader2 && "animate-spin motion-reduce:animate-none")} strokeWidth={Icon === Loader2 ? 2 : 2.5} />
        </span>
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-body font-semibold">{title}</p>
          <p className="mt-0.5 text-body text-muted-foreground">{text}</p>
        </div>
        {action && <div className="flex w-full flex-wrap gap-2 pl-13 sm:w-auto sm:pl-0">{action}</div>}
      </div>
    </Card>
  );
}

const checkCount = (criteria: string) => {
  const n = criteria.trim().split("\n").length;
  return n === 1 ? "1 check" : `${n} checks`;
};

const jobsBusy = (d: ProjectDetail) => d.jobs.some((j) => j.status === "queued" || j.status === "running");

export function Project({ id, tab, onChange }: { id: number; tab: "runs" | "setup"; onChange?: () => Promise<void> }) {
  const { data: p, reload } = useResource<ProjectDetail>(`/projects/${id}`, jobsBusy);
  const hash = useHash();
  const [criteria, setCriteria] = useState("");
  const [model, setModel] = useState("");
  const [editing, setEditing] = useState(false);
  const [pr, setPr] = useState("");
  const [busy, setBusy] = useState(false);
  const [trackerError, setTrackerError] = useState<string | null>(null);
  /** Why the server did not start the PR typed into Test PR, e.g. a fork that waits for a maintainer. */
  const [refused, setRefused] = useState<{ pr: string; why: string } | null>(null);
  /** Shown at once on a click; the server's list takes over again after the save. */
  const [sizes, setSizes] = useState<string[] | null>(null);
  /** Target branches shown at once on a click, like the sizes; undefined: the server's. */
  const [targets, setTargets] = useState<string[] | null | undefined>(undefined);

  if (!p) return <PageState path={`/projects/${id}`} what="the project" />;

  const post = async (path: string, body: unknown = {}) => {
    setBusy(true);
    try {
      return await api<{ runId?: number }>(`/projects/${p.id}${path}`, body);
    } finally {
      setBusy(false);
      await reload();
      await onChange?.();
    }
  };
  const edit = (text: string) => {
    setCriteria(text);
    setModel(p.model ?? "");
    setEditing(true);
  };
  const setupJob = p.jobs.find((j) => j.kind === "setup");
  const suggestJob = p.jobs.find((j) => j.kind === "suggest");
  const suggesting = suggestJob?.status === "queued" || suggestJob?.status === "running";
  const openrouter = p.agent === "openrouter";
  const keyAgent = p.agent === "claude" ? "Claude Code" : p.agent === "copilot" ? "GitHub Copilot" : p.agent === "grok" ? "Grok" : null;
  const codex: StepState = p.agent_ready ? "done" : !openrouter && p.codex === "pending" ? "running" : "todo";
  const ownerModel = openrouter ? p.openrouter_model : p.codex_model;
  const crit: StepState = "done";
  const setup: StepState = p.setup === "ready" ? "done" : p.setup === "running" || p.setup === "queued" ? "running" : p.setup === "failed" ? "failed" : "todo";
  const start: StepState = p.active ? "done" : "todo";
  /** Lite: a local repository. Its runs start from the MCP tool verify; there are no PRs, checks or gate. */
  const local = !!p.source;
  const chosen = sizes ?? p.viewports;
  const readOnlySetup = p.role !== "manage";
  const ownBranches = targets === undefined ? p.branches : targets;
  const otherJobs = p.jobs.filter((j) => j.kind !== "run");
  /** The rules for which PRs are tested and how; a local project has only the screen sizes, an iOS one only the PR rules. */
  const rules = p.platform === "linux" || !local;
  /** Tracker access opens by itself when a notice above points at it. */
  const trackerOpen = !!p.trackerNotice || !!p.hasLegacyJiraProjects;
  const change = readOnlySetup ? "Show" : "Change";

  return (
    <>
      <header className="mb-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="min-w-0 text-title font-semibold break-words">{p.repo}</h1>
          <ProjectStatus p={p} />
          {!local && (
            <LinkButton variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground" href={`https://github.com/${p.repo}`} target="_blank" rel="noreferrer" aria-label="Open on GitHub">
              <ExternalLink className="size-4" />
            </LinkButton>
          )}
        </div>
        <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-small text-muted-foreground">
          {local && <Mono className="break-all">{p.source}</Mono>}
          <span>
            Branch <Mono>{p.default_branch}</Mono>
          </span>
          {p.sandbox_id && (
            <span>
              Sandbox <Mono>{p.sandbox_id}</Mono>
            </span>
          )}
        </p>
      </header>

      {p.trackerNotice && (
        <Card className="mb-4 px-4 py-3">
          <Notice tone="info">{p.trackerNotice}</Notice>
        </Card>
      )}

      {p.role !== "manage" && (
        <Notice tone="info" className="mb-4">
          {canRun(p.role) ? "You can run tests. The project creator or a GitHub admin can change setup." : "You have read access. Ask a repository writer to run tests or an admin to change setup."}
        </Notice>
      )}
      {tab === "setup" ? (
        <>
          <SetupStatus setup={setup} agent={codex === "done"} own={p.own} manage={!readOnlySetup} active={!!p.active} tested={p.runs.length > 0} local={local} busy={busy} onStart={() => void post("/active", { active: true }).catch(reportError)} onRuns={() => navigate(`/projects/${p.id}/runs`)} />

          <Card className="mb-6">
            <CardHeader title="Setup" description={local ? "Once per repository. The first verify call of your coding agent prepares it if you have not." : "Once per repository. When the environment is ready and testing is on, every pull request is tested."} />

            <Step
              n={1}
              title="Agent"
              state={codex}
              summary={
                codex === "done" && keyAgent
                  ? `Runs in ${keyAgent} on ${p.own ? "your" : "the project owner's"} key${p.agent_model ? ` · model ${p.agent_model}` : ""}.`
                  : codex === "done"
                    ? openrouter
                      ? `Runs on ${p.own ? "your" : "the project owner's"} OpenRouter key · model ${p.openrouter_model ?? "?"}.`
                      : `Runs on ${p.own ? "your" : "the project owner's"} ChatGPT plan${p.codex_account ? ` (${p.codex_account})` : ""}${p.codex_model ? ` · model ${p.codex_model}` : ""}.`
                    : p.own
                      ? keyAgent
                        ? `Add your ${keyAgent} key once in Settings. It is used for all your projects.`
                        : openrouter
                          ? "Add your OpenRouter key and pick a model once in Settings. They are used for all your projects."
                          : "Connect your ChatGPT plan or an OpenRouter key once in Settings. It is used for all your projects."
                      : "The project owner has not connected an agent yet."
              }
              action={
                p.own && (
                  // The filled "Connect in Settings" is in the status above; this one is the way back later.
                  <Button size="sm" variant={codex === "done" ? "ghost" : "outline"} onClick={() => navigate("/settings")}>
                    {codex === "done" ? "Settings" : "Connect in Settings"}
                  </Button>
                )
              }
            />

            <Step
              n={2}
              title="What to check"
              state={crit}
              summary={
                suggesting
                  ? suggestJob?.status === "queued"
                    ? "Suggestion queued: Codex starts when the sandbox is free."
                    : "Codex reads the repository and proposes checks…"
                  : p.criteria.trim()
                    ? `${checkCount(p.criteria)}${p.model ? ` · model ${p.model}` : ""}`
                    : "Default checks. Let Codex suggest concrete ones for this repo, or write your own."
              }
              action={
                !editing && (
                  <>
                    <Button size="sm" variant="outline" disabled={readOnlySetup || busy || suggesting || codex !== "done"} onClick={() => void post("/suggest").catch(reportError)} title={codex !== "done" ? "Connect an agent in Settings first" : undefined}>
                      {suggesting ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Sparkles className="size-3.5" />} Suggest checks
                    </Button>
                    <Button size="sm" variant="outline" disabled={readOnlySetup} onClick={() => edit(p.criteria)}>
                      Edit
                    </Button>
                  </>
                )
              }
            >
              {p.suggestion && !editing && (
                <div className="rounded-md border border-info/40 bg-info-soft p-3">
                  <div className="mb-2 flex items-center gap-2 text-body font-medium text-info">
                    <Sparkles className="size-3.5" /> Suggested by Codex
                  </div>
                  <Log text={p.suggestion} className="max-h-52" />
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={readOnlySetup} onClick={() => edit(p.suggestion ?? "")}>
                      Review and use
                    </Button>
                    <Button size="sm" variant="ghost" disabled={readOnlySetup || busy} onClick={() => void post("/suggestion/dismiss").catch(reportError)}>
                      Dismiss
                    </Button>
                  </div>
                </div>
              )}
              {suggestJob?.status === "failed" && !p.suggestion && !editing && <Log text={suggestJob.error ?? "The suggestion failed."} className="border-bad/40 text-bad" />}
              {editing && !readOnlySetup ? (
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void post("/criteria", { criteria, model }).then(() => setEditing(false)).catch(reportError);
                  }}
                >
                  <Textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={p.default_checks} aria-label="Checks, one per line" />
                  <div className="flex flex-wrap items-center gap-2">
                    <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder={ownerModel ? `Model (empty = ${ownerModel})` : "Model (empty = Codex default)"} aria-label="Model" className="max-w-64 font-mono" />
                    <Button type="submit" size="sm" disabled={readOnlySetup || busy}>
                      Save
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : (
                <Fold title="The checks" meta={p.criteria.trim() ? checkCount(p.criteria) : "default"}>
                  <div className="p-3">
                    <Log text={p.criteria.trim() || p.default_checks} className="max-h-60" />
                  </div>
                </Fold>
              )}
            </Step>

            <Step
              n={3}
              title="Platform"
              state="done"
              summary={
                p.platform === "macos"
                  ? p.macos_available
                    ? "macOS with Xcode and the iOS Simulator: the tester drives your app in the simulator."
                    : "macOS, but this instance has no macOS sandboxes yet: jobs wait until it has."
                  : "Linux: web apps, APIs and servers, tested in Chrome."
              }
              action={
                <Segmented<"linux" | "macos">
                  label="Platform"
                  size="sm"
                  value={p.platform}
                  disabled={readOnlySetup || busy}
                  options={[
                    { value: "linux", label: "Web app" },
                    { value: "macos", label: "iOS app", disabled: p.platform !== "macos" && !p.macos_available, title: p.macos_available ? undefined : "This instance has no macOS sandboxes" },
                  ]}
                  onChange={(pl) => {
                    if (pl === p.platform) return;
                    if (setup !== "todo" && !window.confirm("Switching the platform resets the environment: Prepare runs again in a sandbox of the new platform.")) return;
                    void post("/platform", { platform: pl }).catch(reportError);
                  }}
                />
              }
            />

            <Step
              n={4}
              id="environment"
              title="Environment"
              state={setup}
              summary={
                setup === "done"
                  ? "Recipe ready: the copy starts and stops cleanly."
                  : setup === "running"
                    ? "Codex writes the scripts and builds the copy. The first build can take an hour."
                    : setup === "failed"
                      ? "The copy did not come up."
                      : "Codex writes scripts that start a production-near copy: prod build, DB with a test user, fakes for payment, mail, AI."
              }
              action={
                setup !== "running" && (
                  <Button size="sm" variant={setup === "done" || codex !== "done" ? "outline" : "default"} disabled={readOnlySetup || busy || codex !== "done"} onClick={() => void post("/setup").catch(reportError)}>
                    {setup === "todo" ? "Prepare" : "Prepare again"}
                  </Button>
                )
              }
            >
              {(setup !== "todo" || setupJob) && (
                <>
                  {p.setup_error && <Log text={p.setup_error} className="border-bad/40 text-bad" />}
                  {setup === "failed" && (
                    <p className="max-w-prose text-body">
                      What to do: the error above is the step that broke in the copy. If your repository&rsquo;s own install or build fails there, fix it in the repository. If the copy needs something it cannot guess, such as a service, a seed command or an environment variable, write it under What to check. Then Prepare again.
                    </p>
                  )}
                  {(setupJob?.log || p.proof || p.notes || p.recipe) && (
                    <div className="space-y-2">
                      {setupJob?.log && (
                        // Open while the setup runs; it opens again when a new setup starts.
                        <Fold key={setup} title="Setup log" defaultOpen={setup === "running"}>
                          <div className="p-3">
                            <Log text={setupJob.log} />
                          </div>
                        </Fold>
                      )}
                      {p.proof && (
                        <Fold title="Screenshot after setup">
                          <div className="p-3">
                            <ShotList shots={[{ src: `/api/projects/${p.id}/setup-proof.png`, caption: "The app on the copy after setup" }]} className="max-w-xl" />
                          </div>
                        </Fold>
                      )}
                      {p.notes && (
                        <Fold title="NOTES.md">
                          <div className="p-3">
                            <Log text={p.notes} />
                          </div>
                        </Fold>
                      )}
                      {p.recipe && (
                        <Fold title="verify.yml">
                          <div className="p-3">
                            <Log text={p.recipe} />
                          </div>
                        </Fold>
                      )}
                    </div>
                  )}
                </>
              )}
            </Step>

            {!local && (
              <Step
                n={5}
                title="Test pull requests"
                state={start}
                summary={p.active ? "On: every matching PR gets the check gespann/verify and a comment." : setup === "done" ? "Off: new pull requests are not tested. Start to test them." : "Off. You can start once the environment is ready."}
                action={
                  // The filled "Start testing pull requests" is in the status above.
                  <Button size="sm" variant="outline" disabled={readOnlySetup || busy || setup !== "done"} onClick={() => void post("/active", { active: !p.active }).catch(reportError)}>
                    {p.active ? "Pause" : "Start"}
                  </Button>
                }
              />
            )}
          </Card>

          {rules && (
            <Card className="mb-6">
              <CardHeader title="Testing rules" description={local ? "The sizes every check runs at. A change applies from the next run." : "Which pull requests are tested, at which sizes, and what a result does. A change applies from the next run."} />

              {p.platform === "linux" && (
                <Disclosure
                  title="Screen sizes"
                  label={change}
                  summary={
                    chosen.length === 0
                      ? "The browser's own size, 1440 × 900. Pick the sizes your users have."
                      : `Every check runs at ${chosen.length === 1 ? "one size" : `${chosen.length} sizes at once, side by side`}: ${p.viewport_presets
                          .filter((v) => chosen.includes(v.id))
                          .map((v) => v.name)
                          .join(", ")}.`
                  }
                >
                  <ScreenSizes
                    presets={p.viewport_presets}
                    selected={chosen}
                    disabled={readOnlySetup || sizes !== null}
                    onChange={(next) => {
                      setSizes(next);
                      void post("/viewports", { viewports: next }).finally(() => setSizes(null)).catch(reportError);
                    }}
                  />
                  {chosen.length > 1 && <p className="mt-3 text-small text-muted-foreground">The tester sees every size at once; each size beyond the first adds about a quarter of the run time.</p>}
                </Disclosure>
              )}

              {!local && (
                <>
                  <Disclosure title="Target branches" label={change} summary={branchesSummary(ownBranches, p.recipe_branches)}>
                    <TargetBranches
                      projectId={p.id}
                      defaultBranch={p.default_branch}
                      own={ownBranches}
                      recipe={p.recipe_branches}
                      disabled={readOnlySetup || targets !== undefined}
                      onChange={(next) => {
                        setTargets(next);
                        void post("/branches", { branches: next }).finally(() => setTargets(undefined)).catch(reportError);
                      }}
                    />
                  </Disclosure>

                  <Toggle
                    label="Merge gate"
                    on={!!p.gate}
                    disabled={readOnlySetup || busy}
                    onChange={(on) => void post("/gate", { gate: on }).catch(reportError)}
                    summary={p.gate === 2 ? "On: tested PRs stay drafts while testing and when a failure is confirmed." : p.gate ? "On: a FAIL fails the check gespann/verify, and PRs with the label gespann stay drafts until they pass." : "Off: results are reported, the check never fails, merging stays free."}
                  >
                    {p.gate === 2 ? <>To release this commit, click Ready for review or comment <Mono>/gespann approve &lt;full commit SHA&gt;</Mono>.</> : <>A PR with the label <Mono>gespann</Mono> stays a draft, which GitHub cannot merge, until its current commit passes. To merge anyway, comment <Mono>/gespann approve &lt;full commit SHA&gt;</Mono>, click Ready for review, or remove the label. Turning the gate off releases every PR it holds.</>}
                  </Toggle>
                  {!!p.gate && (
                    <Toggle
                      label="Hold only confirmed failures"
                      on={p.gate === 2}
                      disabled={readOnlySetup || busy}
                      onChange={(on) => void post("/gate", { gate: on ? "confirmed" : true }).catch(reportError)}
                      summary="Hold every eligible PR during testing, even without a label. Release skipped tests and warnings."
                    >
                      Failed checks may use an extra test on the base branch. Existing failures, missing evidence, broken environments and exhausted credits do not hold the PR. Turn this off to use the strict label rule.
                    </Toggle>
                  )}

                  <Toggle
                    label="Target images"
                    on={!!p.target_images}
                    disabled={readOnlySetup || busy}
                    onChange={(on) => void post("/target-images", { on }).catch(reportError)}
                    summary={p.target_images ? "On: a mockup or design in the PR or its issues is compared with the copy, and a PR that looks different fails." : "Off: images in the PR and its issues are not read."}
                  >
                    The tester reads the images in the PR text and in linked GitHub, Linear and Jira issues, decides which ones show how the result should look, and checks the copy against them. A screenshot of a bug or of the author&rsquo;s own result does not count. Applies from the next run.
                  </Toggle>
                </>
              )}
            </Card>
          )}

          <AccessCard projectId={p.id} entries={p.access} policy={p.access_policy} branch={p.default_branch} own={p.role === "manage"} approves={p.own} focus={new URLSearchParams(location.search).get("access")} onChange={reload} />

          <section aria-labelledby="more-settings" className="space-y-3">
            <h2 id="more-settings" className="text-body font-semibold">
              More settings
            </h2>

            {!local && p.own && p.trackerPolicy && (
              <Fold title="Tracker access" meta={trackerOpen ? "needs a look" : undefined} defaultOpen={trackerOpen}>
                <form
                  key={JSON.stringify(p.trackerPolicy)}
                  className="grid gap-4 p-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setTrackerError(null);
                    const data = new FormData(event.currentTarget);
                    const keys = (name: string) => String(data.get(name) ?? "").trim().split(/[\s,]+/).filter(Boolean);
                    void post("/tracker-policy", {
                      linearTeams: keys("linearTeams"),
                      jiraProjects: keys("jiraProjects"),
                      confluenceSpaces: keys("confluenceSpaces"),
                      publishDetails: data.has("publishDetails"),
                    }).catch((err: Error) => setTrackerError(err.message));
                  }}
                >
                  <p className="text-body text-muted-foreground">Connect Linear or Jira in Settings. Add team, project or space keys to let this project read more issue context.</p>
                  {p.hasLegacyJiraProjects && <p className="text-body text-muted-foreground">Jira project keys from recent runs before the upgrade are prefilled. Saving applies the keys listed below.</p>}
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label="Linear team keys">
                      <Input name="linearTeams" defaultValue={p.trackerPolicy.linearTeams.join(", ")} />
                    </Field>
                    <Field label="Jira project keys">
                      <Input name="jiraProjects" defaultValue={p.trackerPolicy.jiraProjects.join(", ")} />
                    </Field>
                    <Field label="Confluence space keys">
                      <Input name="confluenceSpaces" defaultValue={p.trackerPolicy.confluenceSpaces.join(", ")} />
                    </Field>
                  </div>
                  <Checkbox name="publishDetails" defaultChecked={p.trackerPolicy.publishDetails} label="Publish tracker-based test details and proof on GitHub when the repository is public" />
                  {trackerError && <Notice tone="bad">{trackerError}</Notice>}
                  <Button type="submit" size="sm" variant="outline" className="justify-self-start" disabled={busy}>
                    Save tracker access
                  </Button>
                </form>
              </Fold>
            )}

            <WebhookCard projectId={p.id} webhook={p.webhook} own={p.role === "manage"} open={hash === "webhook"} onChange={reload} />

            {p.platform === "linux" && <KitsCard projectId={p.id} kits={p.kits} own={p.role === "manage"} open={hash === "kits"} onChange={reload} />}

            {otherJobs.length > 0 && (
              <Fold title="Jobs" meta={otherJobs.length === 1 ? "1 job" : `${otherJobs.length} jobs`}>
                {otherJobs.map((j) => (
                  <div key={j.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-body last:border-0">
                    <Mono className="w-10 text-muted-foreground">#{j.id}</Mono>
                    <span className="w-14">{j.kind}</span>
                    <JobStatus job={j} />
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{j.error ?? ""}</span>
                    <span className="text-muted-foreground">{ago(j.created)}</span>
                  </div>
                ))}
              </Fold>
            )}
          </section>
        </>
      ) : (
        <>
          {local ? null : setup !== "done" ? (
            <Card className={setup === "failed" ? "mb-6 border-bad/40" : "mb-6 border-info/40"}>
              <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Wrench className="size-4 text-info" />
                <span className="min-w-0 flex-1 text-body">
                  {setup === "failed"
                    ? "The setup failed, so pull requests cannot be tested yet. The Setup page shows what broke and what to change."
                    : setup === "running"
                      ? "The setup is building a copy of your app; this can take up to an hour. Pull requests are tested once it is done."
                      : "Pull requests can be tested once the setup is done. It runs once per repository."}
                </span>
                <Button size="sm" onClick={() => navigate(`/projects/${p.id}/setup`)}>
                  {setup === "failed" ? "See why" : "Go to setup"}
                </Button>
              </div>
            </Card>
          ) : (
            !p.active && (
              <Card className="mb-6 border-warn/40">
                <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <span className="min-w-0 flex-1 text-body">New pull requests are not tested automatically while testing is paused.</span>
                  <Button size="sm" disabled={busy || p.role !== "manage"} onClick={() => void post("/active", { active: true }).catch(reportError)}>
                    Start testing
                  </Button>
                </div>
              </Card>
            )
          )}
          {refused && (
            <Card className="mb-6 border-warn/40 px-4 py-3">
              <Notice tone="warn">
                PR #{refused.pr} was not started: {refused.why}
              </Notice>
            </Card>
          )}
          <div className="flex items-start gap-6">
            <div className="min-w-0 flex-1">
              <PrRuns
                projectId={p.id}
                runs={p.runs}
                counts={p.run_counts}
                branches={local}
                closed={p.closed}
                header={
                  <CardHeader
                    // Never broken over two lines: on a narrow phone the form wraps under the title instead.
                    title={<span className="whitespace-nowrap">{local ? "Branches" : "Pull requests"}</span>}
                    description={local ? "Each branch your coding agent verified, with all its runs. Select a row to open its latest run." : "Each pull request once, with all its runs. Select a row to open its latest run."}
                    // Phones: every row carries a chevron, so the line would only push the list down.
                    descriptionClassName="hidden sm:block"
                    // Phones show the title alone, so it centres on the taller form beside it.
                    className="items-center sm:items-start"
                    action={
                      !local && canRun(p.role) && (
                        <form
                          className="flex items-center gap-2"
                          onSubmit={(e) => {
                            e.preventDefault();
                            setRefused(null);
                            void attempt(post("/runs", { pr: Number(pr) })).then((r) => {
                              if (r.error !== undefined) setRefused({ pr, why: r.error });
                              else if (r.value.runId) navigate(`/runs/${r.value.runId}`);
                            }).catch(reportError);
                          }}
                        >
                          <Input value={pr} onChange={(e) => setPr(e.target.value.replace(/\D/g, ""))} placeholder="PR #" inputMode="numeric" aria-label="Pull request number" className="h-11 w-20 font-mono sm:h-9" disabled={setup !== "done"} />
                          <Button size="sm" variant="outline" className="h-11 sm:h-8" disabled={busy || setup !== "done" || !pr}>
                            <Play className="size-3.5" /> Test PR
                          </Button>
                        </form>
                      )
                    }
                  />
                }
              />
            </div>
            <RunsPanel runs={p.runs} repo={p.repo} />
          </div>

        </>
      )}
    </>
  );
}
