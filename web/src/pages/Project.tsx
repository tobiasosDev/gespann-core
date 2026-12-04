import { canRun } from "../api.ts";
import { Check, Circle, ExternalLink, Loader2, Play, Sparkles, Wrench, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ago, api, attempt, type ProjectDetail } from "../api.ts";
import { AccessCard } from "../components/Access.tsx";
import { KitsCard } from "../components/Kits.tsx";
import { PrRuns, RunsPanel } from "../components/PrRuns.tsx";
import { ScreenSizes } from "../components/ScreenSizes.tsx";
import { ShotList } from "../components/Shots.tsx";
import { branchesSummary, TargetBranches } from "../components/TargetBranches.tsx";
import { PageState } from "../components/states.tsx";
import { Button, Card, CardHeader, Checkbox, Input, LinkButton, Log, Mono, Segmented, Textarea } from "../components/ui.tsx";
import { navigate, useHash, useResource } from "../live.ts";
import { JobStatus, ProjectStatus } from "../nav.tsx";

type StepState = "done" | "running" | "failed" | "todo";

function StepIcon({ state }: { state: StepState }) {
  if (state === "done") return <Check className="size-4 text-ok" />;
  if (state === "running") return <Loader2 className="size-4 animate-spin text-info motion-reduce:animate-none" />;
  if (state === "failed") return <X className="size-4 text-bad" />;
  return <Circle className="size-4 text-muted-foreground" />;
}

/**
 * The ref of the step a link points to. Module-level, so React calls it when the step shows or the link starts
 * pointing at it, not on every render: a poll or an action must not pull the page back to the step.
 */
const land = (el: HTMLElement | null) => el?.scrollIntoView({ block: "start" });

function Step({ n, title, state, summary, action, children, id }: { n: number; title: string; state: StepState; summary: ReactNode; action?: ReactNode; children?: ReactNode; id?: string }) {
  // A link to this step (a run page's "Fix the test copy" leads to #environment) lands on it once the page shows.
  const hash = useHash();
  return (
    <div id={id} ref={id && hash === id ? land : undefined} className="scroll-mt-16 border-b border-border last:border-0 md:scroll-mt-4">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <StepIcon state={state} />
        <span className="w-4 font-mono text-small text-muted-foreground">{n}</span>
        <span className="flex-1 font-medium whitespace-nowrap sm:w-44 sm:flex-none sm:whitespace-normal">{title}</span>
        {/* Phones: the summary takes its own line under the title instead of a narrow column beside it. */}
        <span className="order-last min-w-0 basis-full pl-14 text-body break-words text-muted-foreground sm:order-none sm:basis-0 sm:flex-1 sm:pl-0">{summary}</span>
        {action}
      </div>
      {children && <div className="px-4 pb-4 pl-[3.75rem]">{children}</div>}
    </div>
  );
}

/**
 * The setup page is long: this says at the top where the project stands and what comes next, from "connect a
 * tester" to the first pull request. It reads `active` as it is, so it fits whether testing starts on its own
 * after the setup or waits for Start.
 */
function NextStep({ setup, agent, own, manage, active, tested, busy, onStart, onRuns }: { setup: StepState; agent: boolean; own: boolean; manage: boolean; active: boolean; tested: boolean; busy: boolean; onStart: () => void; onRuns: () => void }) {
  let tone = "border-info/40";
  let text: string;
  let action: ReactNode = null;
  if (!agent) {
    text = own ? "Next: connect a tester in Settings. The environment is set up as soon as one is connected." : "Waiting for the project owner to connect a tester.";
    if (own)
      action = (
        <Button size="sm" onClick={() => navigate("/settings")}>
          Connect in Settings
        </Button>
      );
  } else if (setup === "running") {
    text = "The tester is building a copy of your app. This can take up to an hour; you can leave this page.";
    action = (
      <LinkButton size="sm" variant="outline" href="#environment">
        Show the setup log
      </LinkButton>
    );
  } else if (setup === "failed") {
    tone = "border-bad/40";
    text = "The setup failed: the copy of your app did not come up. Environment shows what broke and what to change.";
    action = (
      <LinkButton size="sm" variant="outline" href="#environment">
        See what broke
      </LinkButton>
    );
  } else if (setup === "todo") {
    text = "Next: Prepare the environment below.";
  } else if (!active && manage) {
    tone = "border-ok/40";
    text = "The environment is ready. Start testing, and every new pull request gets a verdict.";
    action = (
      <Button size="sm" disabled={busy} onClick={onStart}>
        Start testing pull requests
      </Button>
    );
  } else if (!tested) {
    tone = "border-ok/40";
    text = "Ready. Open or update a pull request; its verdict lands on the pull request and under Runs, usually within a few minutes.";
    action = (
      <Button size="sm" variant="outline" onClick={onRuns}>
        Test an open pull request
      </Button>
    );
  } else return null;
  return (
    <Card className={`mb-4 ${tone}`} role="status">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        {setup === "running" && agent ? <Loader2 className="size-4 shrink-0 animate-spin text-info motion-reduce:animate-none" /> : null}
        <span className="min-w-0 grow basis-64 text-body">{text}</span>
        {action}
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
  /** The last numbered step before Environment: Screen sizes is only there for web apps. */
  const step = p.platform === "linux" ? 4 : 3;
  const readOnlySetup = p.role !== "manage";
  const ownBranches = targets === undefined ? p.branches : targets;

  return (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <h1 className="text-title font-semibold">{p.repo}</h1>
        <ProjectStatus p={p} />
        {local ? (
          <Mono className="text-small text-muted-foreground">{p.source}</Mono>
        ) : (
          <a className="text-muted-foreground hover:text-foreground" href={`https://github.com/${p.repo}`} target="_blank" rel="noreferrer" aria-label="Open on GitHub">
            <ExternalLink className="size-4" />
          </a>
        )}
        <span className="ml-auto flex items-center gap-3 font-mono text-small text-muted-foreground">
          <span>branch {p.default_branch}</span>
          {p.sandbox_id && <span>sandbox {p.sandbox_id}</span>}
        </span>
      </div>

      {p.trackerNotice && (
        <Card className="mb-4 px-4 py-3 text-body">{p.trackerNotice}</Card>
      )}

      {p.role !== "manage" && <p className="mb-4 text-body text-muted-foreground">{canRun(p.role) ? "You can run tests. The project creator or a GitHub admin can change setup." : "You have read access. Ask a repository writer to run tests or an admin to change setup."}</p>}
      {tab === "setup" ? (
        <>
      {!local && <NextStep setup={setup} agent={codex === "done"} own={p.own} manage={!readOnlySetup} active={!!p.active} tested={p.runs.length > 0} busy={busy} onStart={() => void post("/active", { active: true }).catch(reportError)} onRuns={() => navigate(`/projects/${p.id}/runs`)} />}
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
              <Button size="sm" variant={codex === "done" ? "ghost" : "default"} onClick={() => navigate("/settings")}>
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
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={readOnlySetup || busy || suggesting || codex !== "done"} onClick={() => void post("/suggest").catch(reportError)} title={codex !== "done" ? "Connect an agent in Settings first" : undefined}>
                  {suggesting ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" /> : <Sparkles className="size-3.5" />} Suggest checks
                </Button>
                <Button size="sm" variant="outline" disabled={readOnlySetup} onClick={() => edit(p.criteria)}>
                  Edit
                </Button>
              </div>
            )
          }
        >
          {p.suggestion && !editing && (
            <div className="mb-3 rounded-md border border-info/40 bg-info/5 p-3">
              <div className="mb-2 flex items-center gap-2 text-body font-medium text-info">
                <Sparkles className="size-3.5" /> Suggested by Codex
              </div>
              <Log text={p.suggestion} className="max-h-52" />
              <div className="mt-2 flex gap-2">
                <Button
                  size="sm"
                  disabled={readOnlySetup}
                  onClick={() => edit(p.suggestion ?? "")}
                >
                  Review and use
                </Button>
                <Button size="sm" variant="ghost" disabled={readOnlySetup || busy} onClick={() => void post("/suggestion/dismiss").catch(reportError)}>
                  Dismiss
                </Button>
              </div>
            </div>
          )}
          {suggestJob?.status === "failed" && !p.suggestion && !editing && <Log text={suggestJob.error ?? "The suggestion failed."} className="mb-3 border-bad/40 text-bad" />}
          {editing && !readOnlySetup ? (
            <form
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void post("/criteria", { criteria, model }).then(() => setEditing(false)).catch(reportError);
              }}
            >
              <Textarea value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={p.default_checks} />
              <div className="flex items-center gap-2">
                <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder={ownerModel ? `Model (empty = ${ownerModel})` : "Model (empty = Codex default)"} className="max-w-64 font-mono" />
                <Button type="submit" size="sm" disabled={readOnlySetup || busy}>
                  Save
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <Log text={p.criteria.trim() || p.default_checks} className="max-h-40" />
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

        {p.platform === "linux" && (
        <Step
          n={4}
          title="Screen sizes"
          state="done"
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
          {chosen.length > 1 && <p className="mt-2 text-body text-muted-foreground">The tester sees every size at once; each size beyond the first adds about a quarter of the run time.</p>}
        </Step>
        )}

        {!local && (
          <Step n={step + 1} title="Target branches" state="done" summary={branchesSummary(ownBranches, p.recipe_branches)}>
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
          </Step>
        )}

        <Step
          n={local ? step + 1 : step + 2}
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
              <Button size="sm" variant={setup === "done" ? "outline" : "default"} disabled={readOnlySetup || busy || codex !== "done"} onClick={() => void post("/setup").catch(reportError)}>
                {setup === "todo" ? "Prepare" : "Prepare again"}
              </Button>
            )
          }
        >
          {(setup !== "todo" || setupJob) && (
            <div className="space-y-2">
              {p.setup_error && <Log text={p.setup_error} className="border-bad/40 text-bad" />}
              {setup === "failed" && (
                <p className="text-body">
                  What to do: the error above is the step that broke in the copy. If your repository's own install or build fails there, fix it in the repository. If the copy needs something it cannot guess, such as a service, a seed command or an environment variable, write it under What to check. Then Prepare again.
                </p>
              )}
              {setupJob?.log && (
                <details open={setup === "running"}>
                  <summary className="cursor-pointer text-body text-muted-foreground">Setup log</summary>
                  <Log text={setupJob.log} className="mt-2" />
                </details>
              )}
              {p.proof && (
                <details>
                  <summary className="cursor-pointer text-body text-muted-foreground">Screenshot after setup</summary>
                  <ShotList shots={[{ src: `/api/projects/${p.id}/setup-proof.png`, caption: "The app on the copy after setup" }]} className="mt-2 max-w-xl" />
                </details>
              )}
              {p.notes && (
                <details>
                  <summary className="cursor-pointer text-body text-muted-foreground">NOTES.md</summary>
                  <Log text={p.notes} className="mt-2" />
                </details>
              )}
              {p.recipe && (
                <details>
                  <summary className="cursor-pointer text-body text-muted-foreground">verify.yml</summary>
                  <Log text={p.recipe} className="mt-2" />
                </details>
              )}
            </div>
          )}
        </Step>

        {!local && (
          <>
            <Step
              n={step + 3}
              title="Test pull requests"
              state={start}
              summary={p.active ? "On: every matching PR gets the check gespann/verify and a comment." : setup === "done" ? "Off: new pull requests are not tested. Start to test them." : "Off. You can start once the environment is ready."}
              action={
                <Button size="sm" variant={p.active || setup !== "done" ? "outline" : "default"} disabled={readOnlySetup || busy || setup !== "done"} onClick={() => void post("/active", { active: !p.active }).catch(reportError)}>
                  {p.active ? "Pause" : "Start"}
                </Button>
              }
            />

            <Step
              n={step + 4}
              title="Merge gate"
              state={p.gate ? "done" : "todo"}
              summary={p.gate ? "On: a FAIL fails the check gespann/verify, and PRs with the label gespann stay drafts until they pass." : "Off: results are reported, the check never fails, merging stays free."}
              action={
                <Button size="sm" variant="outline" disabled={readOnlySetup || busy} onClick={() => void post("/gate", { gate: !p.gate }).catch(reportError)}>
                  {p.gate ? "Turn off" : "Turn on"}
                </Button>
              }
            >
              <p className="mt-2 text-body text-muted-foreground">
                A PR with the label <Mono>gespann</Mono> stays a draft, which GitHub cannot merge, until its current commit passes. To merge anyway, comment <Mono>/gespann approve &lt;full commit SHA&gt;</Mono>, click Ready for review, or remove the label. Turning the gate off releases every PR it holds.
              </p>
            </Step>

            <Step
              n={step + 5}
              title="Target images"
              state={p.target_images ? "done" : "todo"}
              summary={p.target_images ? "On: a mockup or design in the PR or its issues is compared with the copy, and a PR that looks different fails." : "Off: images in the PR and its issues are not read."}
              action={
                <Button size="sm" variant="outline" disabled={readOnlySetup || busy} onClick={() => void post("/target-images", { on: !p.target_images }).catch(reportError)}>
                  {p.target_images ? "Turn off" : "Turn on"}
                </Button>
              }
            >
              <p className="mt-2 text-body text-muted-foreground">
                The tester reads the images in the PR text and in linked GitHub, Linear and Jira issues, decides which ones show how the result should look, and checks the copy against them. A screenshot of a bug or of the author's own result does not count. Applies from the next run.
              </p>
            </Step>
          </>
        )}
      </Card>

      {!local && p.own && p.trackerPolicy && (
        <Card className="mb-6">
          <CardHeader title="Tracker access" description="Connect Linear or Jira in Settings. Add team, project or space keys to let this project read more issue context." />
          <form
            key={JSON.stringify(p.trackerPolicy)}
            className="grid gap-3 p-4"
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
            {p.hasLegacyJiraProjects && (
              <p className="text-body text-muted-foreground">Jira project keys from recent runs before the upgrade are prefilled. Saving applies the keys listed below.</p>
            )}
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="grid gap-1 text-small">Linear team keys<Input name="linearTeams" defaultValue={p.trackerPolicy.linearTeams.join(", ")} /></label>
              <label className="grid gap-1 text-small">Jira project keys<Input name="jiraProjects" defaultValue={p.trackerPolicy.jiraProjects.join(", ")} /></label>
              <label className="grid gap-1 text-small">Confluence space keys<Input name="confluenceSpaces" defaultValue={p.trackerPolicy.confluenceSpaces.join(", ")} /></label>
            </div>
            <Checkbox name="publishDetails" defaultChecked={p.trackerPolicy.publishDetails} label="Publish tracker-based test details and proof on GitHub when the repository is public" />
            {trackerError && <p role="alert" className="text-small text-bad">{trackerError}</p>}
            <Button type="submit" size="sm" variant="outline" className="justify-self-start" disabled={busy}>Save tracker access</Button>
          </form>
        </Card>
      )}

      {p.platform === "linux" && <KitsCard projectId={p.id} kits={p.kits} own={p.role === "manage"} onChange={reload} />}

      <AccessCard projectId={p.id} entries={p.access} policy={p.access_policy} branch={p.default_branch} own={p.role === "manage"} approves={p.own} focus={new URLSearchParams(location.search).get("access")} onChange={reload} />

      {p.jobs.some((j) => j.kind !== "run") && (
        <details className="mt-6">
          <summary className="cursor-pointer text-body text-muted-foreground">Jobs</summary>
          <Card className="mt-2">
            {p.jobs
              .filter((j) => j.kind !== "run")
              .map((j) => (
                <div key={j.id} className="flex items-center gap-3 border-b border-border px-4 py-2 text-body last:border-0">
                  <Mono className="w-10 text-muted-foreground">#{j.id}</Mono>
                  <span className="w-14">{j.kind}</span>
                  <JobStatus job={j} />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{j.error ?? ""}</span>
                  <span className="text-muted-foreground">{ago(j.created)}</span>
                </div>
              ))}
          </Card>
        </details>
      )}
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
            <Card className="mb-6 border-warn/40" role="alert">
              <p className="px-4 py-3 text-body">
                PR #{refused.pr} was not started: {refused.why}
              </p>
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
