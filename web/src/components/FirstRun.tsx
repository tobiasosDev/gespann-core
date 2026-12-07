import { Check, Circle, ExternalLink, Loader2, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api, attempt, type Me, type ModuleStep, type ProjectRow, type RepoGroup, type Settings, type Tokens } from "../api.ts";
import { codingAgentStep, firstRunSteps, moduleStepState, type StepState as State } from "../firstRun.ts";
import { navigate, useResource } from "../live.ts";
import { agentReady } from "../pages/Settings.tsx";
import { Button, Card, CardHeader, cn, ErrorState, LinkButton, Loading, Notice } from "./ui.tsx";

const ICON: Record<State, ReactNode> = {
  done: <Check className="size-4 text-ok" aria-hidden="true" />,
  now: <Circle className="size-4 fill-current text-info" aria-hidden="true" />,
  working: <Loader2 className="size-4 animate-spin text-info motion-reduce:animate-none" aria-hidden="true" />,
  failed: <X className="size-4 text-bad" aria-hidden="true" />,
  later: <Circle className="size-4 text-muted-foreground" aria-hidden="true" />,
};
const SAID: Record<State, string> = { done: "done", now: "your turn", working: "gespann is working on it", failed: "needs you", later: "later" };

function Step({ n, title, state, children, action }: { n: number; title: string; state: State; children: ReactNode; action?: ReactNode }) {
  const open = state === "now" || state === "working" || state === "failed";
  return (
    <li className={cn("flex gap-3 border-b border-border px-4 py-3.5 last:border-0", open && "bg-muted/40")} aria-current={open ? "step" : undefined}>
      <span className="mt-1 flex shrink-0 items-center gap-2 self-start">
        {ICON[state]}
        <span className="w-3 font-mono text-small text-muted-foreground">{n}</span>
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn("font-medium", state === "later" && "text-muted-foreground")}>
          {title} <span className="sr-only">({SAID[state]})</span>
        </p>
        {/* Steps after the current one stay one line: what comes later, not what to do now. */}
        {state !== "later" && <div className="mt-0.5 text-body break-words text-muted-foreground">{children}</div>}
        {open && action && <div className="mt-3 flex flex-wrap gap-2">{action}</div>}
      </div>
    </li>
  );
}

/**
 * The way from sign-in to the first verdict, shown on Projects until a project has its first run: connect a
 * tester, install the GitHub App, add a repository, let the setup build the copy, test a pull request.
 * Each step says what happens and leads to the one action it needs. A server module may add steps after the GitHub
 * App (e.g. a plan), and the user's own coding agent gets a step while the setup runs. Whether testing starts on its own after
 * the setup or needs the Start button, the last step reads the project's state and fits either.
 */
export function FirstRun({ projects, onChange }: { projects: ProjectRow[]; onChange: () => Promise<void> }) {
  const me = useResource<Me>("/me").data;
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const settings = useResource<Settings>("/settings");
  const repos = useResource<{ groups: RepoGroup[] }>("/repos");
  // Both optional: a failure leaves out the module's steps, or shows the coding-agent step as not done yet.
  const extra = useResource<{ steps: ModuleStep[] }>("/first-run").data?.steps ?? [];
  const tokens = useResource<Tokens>("/tokens").data;
  // This card is the whole page for a new user (Projects hides its empty list), so it never renders nothing:
  // a failed request says so with Try again, a slow one shows the card's shape.
  const failed = [
    { r: settings, what: "your tester settings" },
    { r: repos, what: "your repositories" },
  ].find((f) => !f.r.data && f.r.error !== null);
  if (failed) return <ErrorState className="mb-6" status={failed.r.status} detail={failed.r.error} what={failed.what} onRetry={failed.r.reload} />;
  if (!me || !settings.data || !repos.data)
    return (
      <Card className="mb-6">
        <CardHeader title="Get your first verdict" />
        <Loading lines={5} label="Loading your first steps" className="p-4" />
      </Card>
    );

  const agent = agentReady(settings.data);
  const installed = repos.data.groups.length > 0;
  const {
    states: [s1, s2, s3, s4, s5],
    lead,
    needsStart,
  } = firstRunSteps(agent, installed, projects);
  // Done only once an agent called the MCP endpoint: a token made but never used is no connection.
  const coding = codingAgentStep(!!tokens?.tokens.some((t) => t.last_used), lead);
  // A module's steps (e.g. a plan) go after the GitHub App: the numbers after them move on by as many.
  const after = 2 + extra.length;

  return (
    <Card className="mb-6">
      <CardHeader title="Get your first verdict" description="A few minutes of your time. The setup then builds a copy of your app on its own, and every pull request gets a verdict with screenshots." />
      <ol>
        <Step
          n={1}
          title="Connect a tester"
          state={s1}
          action={<Button onClick={() => navigate("/settings")}>Connect in Settings</Button>}
        >
          {agent ? "Your tester is connected. It is used for all your projects." : "The tester is the AI agent that clicks through each pull request in a copy of your app. It runs on your own account: a ChatGPT plan, Claude Code, Copilot, Grok or an OpenRouter key. Connect one once; it is used for all your projects."}
        </Step>
        <Step
          n={2}
          title="Install the GitHub App"
          state={s2}
          action={
            me.installUrl ? (
              <LinkButton href={me.installUrl}>
                Install the GitHub App <ExternalLink className="size-3.5" />
              </LinkButton>
            ) : undefined
          }
        >
          {installed
            ? `Installed on ${repos.data.groups.map((g) => g.account).join(", ")}.`
            : me.installUrl
              ? "gespann sees only the repositories you install its GitHub App on. Pick one or more on GitHub; you come back here after."
              : "This gespann has no GitHub App yet. Ask its owner to set one up."}
        </Step>
        {extra.map((m, i) => (
          <Step
            key={m.id}
            n={3 + i}
            title={m.title}
            state={moduleStepState(m.done, installed)}
            action={
              m.action ? (
                <LinkButton href={m.action.href} rel={m.action.href.startsWith("/") ? undefined : "noreferrer"}>
                  {m.action.label}
                  {!m.action.href.startsWith("/") && <ExternalLink className="size-3.5" />}
                </LinkButton>
              ) : undefined
            }
          >
            {m.done ? (m.doneText ?? m.text) : m.text}
          </Step>
        ))}
        <Step n={after + 1} title="Add a repository" state={s3} action={<Button onClick={() => navigate("/projects/new")}>Add a repository</Button>}>
          {lead ? `${lead.repo} is added.` : "Pick the repository whose pull requests gespann should test."}
        </Step>
        <Step
          n={after + 2}
          title="Let gespann set up a copy of your app"
          state={s4}
          action={
            lead && (
              <Button variant={s4 === "failed" ? "default" : "outline"} onClick={() => navigate(`/projects/${lead.id}/setup`)}>
                {s4 === "failed" ? "See why and prepare again" : "Watch the setup"}
              </Button>
            )
          }
        >
          {s4 === "done"
            ? `The copy of ${lead?.repo} starts and stops cleanly.`
            : s4 === "failed"
              ? `The copy of ${lead?.repo} did not come up. The setup page shows the step that broke and what to change.`
              : !agent && lead
                ? "Starts as soon as a tester is connected."
                : "The tester reads your repository and writes scripts that start a production-near copy: a build, a database with a test user, fakes for payment and mail. This runs on its own and can take up to an hour; you can leave this page."}
        </Step>
        <Step
          n={after + 3}
          title="Connect your coding agent"
          state={coding}
          action={<Button variant="outline" onClick={() => navigate("/settings#access")}>Show how to connect</Button>}
        >
          {coding === "done"
            ? "Your coding agent reads each verdict over MCP and fixes what the tester found."
            : "Add gespann to the agent that writes your code: Claude Code, Codex, Cursor or any MCP client. It then reads each verdict, fixes what the tester found and shows you the screenshots in its chat. This is your own agent, not the tester from step 1."}
        </Step>
        <Step
          n={after + 4}
          title="Test a pull request"
          state={s5}
          action={
            lead &&
            (needsStart ? (
              // aria-disabled, not disabled: a disabled button drops keyboard focus to the page. After Start, the
              // same button becomes "Test an open pull request", so focus stays where the user is.
              <Button
                aria-disabled={starting || undefined}
                onClick={() => {
                  if (starting) return;
                  setStarting(true);
                  setStartError(null);
                  void (async () => {
                    const r = await attempt(api(`/projects/${lead.id}/active`, { active: true }));
                    if (r.error !== undefined) setStartError(`Testing did not start: ${r.error}`);
                    await onChange();
                    setStarting(false);
                  })();
                }}
              >
                Start testing pull requests
              </Button>
            ) : (
              <Button variant="outline" onClick={() => navigate(`/projects/${lead.id}/runs`)}>
                Test an open pull request
              </Button>
            ))
          }
        >
          {s5 !== "now"
            ? "Open or update a pull request. The verdict lands on it with screenshots and a video."
            : needsStart
              ? `The copy is ready, but testing is off for ${lead?.repo}. Turn it on, and every new pull request is tested.`
              : `Open or update a pull request in ${lead?.repo}. gespann tests it on its own; the verdict lands on the pull request as the check gespann/verify and on this page, usually within a few minutes.`}
          {startError && (
            <Notice tone="warn" className="mt-2">
              {startError}
            </Notice>
          )}
        </Step>
      </ol>
    </Card>
  );
}
