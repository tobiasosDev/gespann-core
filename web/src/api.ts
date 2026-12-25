import type { RunResult } from "./runs.ts";

/** The worker's one decision about a run (`decision` in `runs.verdict`); absent on runs saved before it. */
export interface Decision {
  outcome: Outcome;
  headline: string;
  lines: string[];
  fix: string | null;
  attempts: { n: number; counts: boolean; tester: string; finish: string; doc: string; partial: { observed: string }[] }[];
}

export type Outcome = "PASS" | "FAIL" | "BLOCKED" | "SKIP";

export interface Me {
  user: { login: string; avatar: string | null } | null;
  githubReady: boolean;
  installUrl: string | null;
  /** gespann lite: one local user, local repositories tested through the MCP tool verify. */
  lite?: boolean;
  /** Pages a server module of this instance adds, shown in the sidebar. */
  links?: { label: string; href: string }[];
  /** The instance sends mail and has no address for this user: ask for one. */
  askEmail?: boolean;
  /** Other ways to sign in, from a server module of this instance: `/auth/with/<id>`. */
  signIn?: { id: string; label: string }[];
  /** Where users of this instance write for help; absent on an instance that set none. */
  support?: string;
}

/** A step a server module adds to the first-run checklist, e.g. choosing a plan. */
export interface ModuleStep {
  id: string;
  title: string;
  text: string;
  done: boolean;
  doneText?: string;
  /** A path on this instance or an https: link. */
  action?: { label: string; href: string };
}

/** One kind of mail in Settings → Mail, with the user's choice. */
export interface MailKind {
  id: string;
  label: string;
  description: string;
  defaultAfter: number;
  /** False for a mail without a streak (the weekly report): no "after … in a row". */
  streak: boolean;
  on: boolean;
  after: number;
}

export type Cause = "real_bug" | "environment_gap" | "false_alarm" | "other" | "unclear";

/** Counts of one week, one project or the whole period in the overview (src/server/overview.ts). */
export interface OverviewCounts {
  prs: number;
  verdicts: Record<Outcome, number> & { total: number };
  causes: Record<Cause, number>;
  /** FAIL verdicts no later run of the PR passed yet, and their PRs. */
  still_failing: { verdicts: number; prs: number };
  tokens: { runs: number; input: number; cached: number; output: number };
}

/** What gespann found across the user's projects over the last weeks (src/server/overview.ts). */
export interface Overview {
  weeks: number;
  from: string;
  to: string;
  projects_counted: number;
  runs: number;
  totals: OverviewCounts;
  by_week: (OverviewCounts & { week: string })[];
  by_project: (OverviewCounts & { id: number; repo: string })[];
  latest_bugs: { run: number; project: { id: number; repo: string }; pr: number; title: string | null; expected: string; at: string; fixed_by?: number; url: string }[];
}

/** A project's weekly report (src/server/report.ts). */
export interface WeeklyReport {
  timing: { samples:number; median_ms:number | null; p90_ms:number | null; slowest:{ phase:string; ms:number }[] };
  project: { id: number; repo: string };
  week: string;
  end: string;
  partial: boolean;
  runs: number;
  prs: number;
  verdicts: Record<Outcome, number> & { total: number };
  errors: number;
  conflicts: number;
  causes: Record<Cause, number>;
  healed: { tried: number; fixed: number; data: number; after: Record<Outcome | "error", number> };
  merged: number;
  acceptance: null;
  items: { run: number; pr: number; title: string | null; head: string; outcome: "FAIL" | "BLOCKED"; cause: Cause; evidence: string; by?: number }[];
}

export interface MailSettings {
  /** False: the instance has no SMTP_URL and mails nothing. */
  sends: boolean;
  email: string | null;
  /** `github`, another sign-in's id, or `user`. */
  source: string | null;
  pending: string | null;
  maxAfter: number;
  kinds: MailKind[];
}

export interface RunRow {
  /** Queued until the PR's other checks (CI) pass; set in a project's run list. */
  waitingForChecks?: boolean;
  id: number;
  pr: number;
  title: string | null;
  head: string;
  base: string;
  base_ref: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  outcome: Outcome | null;
  created: string;
  started: string | null;
  finished: string | null;
  error: string | null;
  /** JSON list of the files in conflict with the base: the PR was not tested. */
  conflict: string | null;
  /** 1 when the PR comes from a fork: every outside service ran as a fake. */
  fork?: number;
  /** "legacy-worker": an older worker ran it, so the PR's own recipe decided its keys. */
  access_mode?: string | null;
  /** The run has a video of just the change; set in a project's run list. */
  clip?: boolean;
  /** Lite: the local branch this run tests; its `pr` is only a number per branch. */
  branch?: string | null;
}

/** How a run's change is named: its pull request, or in lite its branch. */
export const changeLabel = (r: { pr: number; branch?: string | null }) => r.branch ?? `#${r.pr}`;

export type CodexState = "none" | "pending" | "connected" | "failed";

export interface CodexModel {
  id: string;
  name: string;
  description: string;
  /** OpenAI's Codex credits per 1M tokens. */
  rates: { input: number; cached: number; output: number };
  /** Benchmark result (docs/models.md): right verdicts of `of`, mean credits per test PR. */
  bench?: { right: number; of: number; credits: number };
  /** Best tester for its cost in the benchmark. */
  recommended?: boolean;
  /** A warning from the benchmark, shown when the model is selected. */
  note?: string;
}

/** Who runs the tester: Codex on the user's ChatGPT plan or OpenRouter key, or Claude Code, Copilot or Grok on their key. */
export type KeyAgentId = "claude" | "copilot" | "grok";
export type AgentProvider = "codex" | "openrouter" | KeyAgentId;

/** Claude Code, Copilot or Grok in Settings: what to ask for, and the user's connection (never the key). */
export interface KeyAgent {
  id: KeyAgentId;
  name: string;
  keyUrl: string;
  models: string[];
  /** How to get the key, step by step. */
  steps: string[];
  /** The device-code sign-in's button (Copilot, Grok); null: key only. */
  signIn: string | null;
  connected: boolean;
  label: string | null;
  model: string | null;
  login: { state: "pending" | "connected" | "failed" | string; url: string | null; code: string | null; lines: string } | null;
  /** Where the account is during a test, by the installation's configuration. Missing from older servers. */
  sandbox?: SandboxPlacement;
}

/** Where a tester account is during a test, by the installation's configuration (server `sandboxPlacement`). */
export type SandboxPlace = "out" | "in" | "keyless" | "unknown";
export interface SandboxPlacement {
  place: SandboxPlace | "mixed";
  platforms: { platform: "linux" | "macos"; place: SandboxPlace }[];
  /** Milliseconds from the answer until the heartbeat this rests on is too old; then nothing is promised. */
  expiresIn?: number;
}

/** A model the OpenRouter picker offers; the field takes any other OpenRouter id too. */
export interface OpenRouterModel {
  id: string;
  name: string;
  context: number | null;
  /** US dollars per 1M input, cached input and output tokens. */
  price: { input: number; cached: number; output: number } | null;
  kind: "vision" | "free";
}

export interface Settings {
  agent: AgentProvider;
  openrouter: { connected: boolean; label: string | null; model: string | null; sandbox?: SandboxPlacement };
  keyAgents: KeyAgent[];
  linear: { workspace: { name: string; urlKey: string } | null };
  jira: { site: { url: string; title: string; deployment: "Cloud" | "Server"; user: string } | null };
  codex: {
    state: CodexState;
    account: string | null;
    /** Codex runs against CODEX_BASE_URL: no ChatGPT sign-in. */
    endpoint?: boolean;
    model: string | null;
    sandbox?: SandboxPlacement;
    models: CodexModel[];
    login: { url: string | null; code: string | null; lines: string } | null;
  };
}

/** A server module's card on the Settings page (SettingsSection in src/server/extension.ts). */
export type SettingsRow =
  | { kind: "text"; text: string; tone?: "muted" | "warn" | "bad" }
  | { kind: "meter"; label: string; value: number; max: number }
  | { kind: "button"; label: string; action: string; primary?: boolean; danger?: boolean }
  | { kind: "number"; label: string; name: string; value: number; min?: number; max?: number; step?: number; prefix?: string; button: string; action: string }
  | { kind: "field"; label: string; name: string; placeholder?: string; type?: "text" | "url"; button: string; action: string }
  | { kind: "summary"; title: string; text?: string; tone?: "warn" | "bad"; button?: SettingsButton; meter?: { value: number; max: number; label: string; aside?: string } }
  | { kind: "table"; columns: { label: string; align?: "right" }[]; rows: { cells: string[]; tag?: string; current?: boolean; button?: SettingsButton }[] }
  | { kind: "heading"; text: string }
  | { kind: "note"; text: string };

export interface SettingsButton {
  label: string;
  action?: string;
  href?: string;
  primary?: boolean;
  danger?: boolean;
}

export interface SettingsSection {
  id: string;
  title: string;
  description?: string;
  badge?: { text: string; tone?: "ok" | "bad" | "warn" | "info" | "muted" };
  rows: SettingsRow[];
}

export interface RunningBox {
  job_id: number;
  kind: "login" | "setup" | "run" | "suggest" | "release";
  project_id: number;
  repo: string;
  pr: number | null;
  sandbox_id: string | null;
  started: string;
}

export interface Boxes {
  /** Jobs your sandbox provider runs at once for everyone on it; null when none runs or serves you. */
  host: number | null;
  /** The job service runs, but no sandbox provider of this instance serves your account. */
  noProvider: boolean;
  /** A cap the server module sets for your jobs (e.g. your plan's), with its reason; null for none. */
  cap: { jobs: number; reason: string } | null;
  /** Jobs of your projects that may run at once. */
  limit: number | null;
  /** Your own limit; null when you take what the host allows. */
  own: number | null;
  running: RunningBox[];
  /** Jobs that wait for a free sandbox. */
  queued: number;
  /** PR runs that wait for their PR's other checks (CI) before they need a sandbox. */
  waitingForChecks: number;
  time: { month: string; days: { day: string; seconds: number }[]; monthSeconds: number; totalSeconds: number; jobs: number };
}

export interface ApiToken {
  id: number;
  name: string;
  hint: string;
  created: string;
  last_used: string | null;
  /** Set for an agent's OAuth sign-in; null for a personal token. */
  client: string | null;
}

export interface Tokens {
  tokens: ApiToken[];
  mcpUrl: string;
  /** gespann lite: the MCP endpoint needs no sign-in and no token. */
  lite?: boolean;
}

export interface ProjectRow {
  id: number;
  repo: string;
  /** Lite: the repository's folder on this machine; null for a GitHub repository. */
  source?: string | null;
  default_branch: string;
  setup: "none" | "queued" | "running" | "ready" | "failed";
  active: number;
  /** The newest run, only with what the list shows; `conflict` is set or null, without the files. */
  last?: Pick<RunRow, "id" | "pr" | "branch" | "status" | "outcome" | "conflict" | "created" | "started">;
}

/** What wants a person now, across the user's projects: the sidebar's "Needs a look" (src/server/attention.ts). */
export type AttentionKind = "fail" | "blocked" | "error" | "approval" | "setup";

export interface AttentionItem {
  kind: AttentionKind;
  project: number;
  repo: string;
  run?: number;
  pr?: number;
  branch?: string | null;
  title?: string | null;
  at: string;
}

export interface Attention {
  /** Newest first, at most 50. */
  items: AttentionItem[];
  total: number;
  /** Per project id: how many items, and the heaviest kind. */
  projects: Record<string, { count: number; worst: AttentionKind }>;
  /** Something runs, so the list may change soon. */
  busy: boolean;
}

export interface JobRow {
  id: number;
  kind: "login" | "setup" | "run" | "suggest" | "release";
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  run_id: number | null;
  error: string | null;
  log: string;
  created: string;
}

export interface Viewport {
  id: string;
  name: string;
  width: number;
  height: number;
}

/** One outside service of the project (docs/access.md): faked by the copy, real with a stored key. */
export interface AccessEntry {
  /** The environment variable that carries the key. */
  name: string;
  about: string;
  /** The code that talks to the service: PRs changing it get the key. */
  paths: string[];
  /** False for a key stored for a service the recipe no longer lists. */
  listed: boolean;
  key: { hint: string; updated: string } | null;
  /** Behind gespann's recording proxy: recorded answers first; with a key, a call without one may reach the real service. */
  proxy?: { live: "miss" | "never"; budget: number; upstream?: string };
}

/** One entry of an approved or proposed access list: where its key may go. */
export interface AccessPolicyEntry {
  name: string;
  about: string;
  paths: string[];
  /** The hosts the key is sent to (a proxied service's upstream); empty when the app uses the key itself. */
  hosts: string[];
  proxy?: { upstream: string; url: string; auth: string; live: "miss" | "never"; budget: number; ready: string | null };
}

/** The approved access list (docs/access.md#who-approves-the-list). */
export interface AccessPolicyInfo {
  /** How it came about; null while none is approved. "carried…": carried over at the upgrade, not reviewed. */
  origin: "manager" | "first-setup" | "carried" | "carried-setup" | "carried-repair" | null;
  /** The manager who approved it or started the first setup. */
  by: string | null;
  at: string | null;
  /** Carried over, and a repair on a pull request (not setup) last wrote the saved recipe. */
  repair: boolean;
  entries: AccessPolicyEntry[] | null;
  /** A manager confirms a carried-over list with this token. */
  confirm: { token: string } | null;
  /** Setup or a repair proposes another list; a manager approves it with this token. */
  proposed: { token: string; entries: AccessPolicyEntry[] } | null;
  /** A manager's first setup is under way: its list will count as their approval. */
  first_setup: boolean;
  /** Set while a worker older than the server lets each pull request's recipe decide its keys. */
  legacy_worker: string | null;
}

/** One building block of gespann's catalog (docs/kits.md). */
export interface KitInfo {
  name: string;
  about: string;
  /** `service`: the real software (a database); `fake`: a stand-in for an outside provider. */
  kind: "service" | "fake";
  /** The variables it sets, with its default options. */
  provides: string[];
  options: { name: string; about: string; default?: string }[];
}

/** The catalog, the team's choice per block (absent: the setup decides) and the blocks the recipe uses now. */
export interface Kits {
  catalog: KitInfo[];
  chosen: Record<string, "use" | "own">;
  /** With the variables each sets under the recipe's options. */
  used: { kit: string; options: Record<string, string>; provides: string[] }[];
}

/** How a run used one outside service: the real one with the project's key, or the fake. */
/** A record gespann's repair wrote straight into the copy for this run (docs/recipe.md). */
export interface DataState {
  what: string;
  /** The code or test its shape comes from. */
  source: string;
}

export interface AccessUse {
  name: string;
  about: string;
  real: boolean;
  /** Answers recorded from the real service, replayed by gespann's recording proxy. */
  recorded?: boolean;
  /** A building block of the recipe stood in for it: no key switches it to the real one. */
  block?: boolean;
  why: string;
}

export type ProjectRole = "read" | "run" | "manage";

export const canRun = (role: ProjectRole) => role === "run" || role === "manage";

export type WebhookOutcome = "PASS" | "FAIL" | "BLOCKED" | "SKIP";

/** One delivery of the project webhook (src/server/webhooks.ts DeliveryResult). */
export interface WebhookDelivery {
  at: string;
  event: "run.finished" | "webhook.test";
  status: number;
  ok: boolean;
  attempts: number;
  error: string | null;
}

/** The project webhook as the server shows it: the address's origin only, never the secret. */
export interface WebhookInfo {
  url_hint: string;
  outcomes: WebhookOutcome[];
  created: string;
  last: WebhookDelivery | null;
}

export interface ProjectDetail extends ProjectRow {
  role: ProjectRole;
  webhook: WebhookInfo | null;
  /** Merge gate: 0 off, 1 strict with label, 2 confirmed failures only. */
  gate: number;
  /** Target images: images of the intended result in the PR or its issues are compared with the copy. */
  target_images: number;
  trackerPolicy: { linearTeams: string[]; jiraProjects: string[]; confluenceSpaces: string[]; publishDetails: boolean } | null;
  trackerNotice: string | null;
  hasLegacyJiraProjects: boolean;
  /** Codex sign-in of the project's owner (Settings). */
  codex: CodexState;
  codex_account: string | null;
  codex_model: string | null;
  /** The owner's provider, and whether the agent can run on it (Codex connected, or an OpenRouter key and model). */
  agent: AgentProvider;
  agent_ready: boolean;
  openrouter_model: string | null;
  /** The owner's model for Claude Code, Copilot or Grok; null: the CLI's default. */
  agent_model: string | null;
  own: boolean;
  criteria: string;
  default_checks: string;
  /** Screen sizes the tester checks every PR at (preset ids); empty: the browser's own size. */
  viewports: string[];
  viewport_presets: Viewport[];
  /** What the project's sandboxes run on: `linux` (web apps, servers) or `macos` (iOS apps, in the iOS Simulator). */
  platform: "linux" | "macos";
  /** The instance runs macOS sandboxes. */
  macos_available: boolean;
  /** Target branches set on the project page: PRs into these are tested; empty: any branch; null: the recipe decides. */
  branches: string[] | null;
  /** The recipe's `trigger.branches`; empty: any. */
  recipe_branches: string[];
  suggestion: string | null;
  model: string | null;
  sandbox_id: string | null;
  setup_error: string | null;
  recipe: string | null;
  notes: string | null;
  proof: boolean;
  /** Outside services the copy fakes, and the keys stored for them. */
  access: AccessEntry[];
  /** The approved access list, where it came from, and a proposal waiting for a manager (docs/access.md#who-approves-the-list). */
  access_policy: AccessPolicyInfo;
  /** Building blocks: the catalog, the team's choices and what the recipe uses. */
  kits: Kits;
  /** The newest 50 runs; older ones come from `/projects/:id/runs` (RunsPage). */
  runs: RunRow[];
  /** All of the project's runs by how they ended (web/src/runs.ts `result`); results without runs are left out. */
  run_counts: Partial<Record<RunResult, number>>;
  /** PRs with runs that are merged or closed. */
  closed: { pr: number; merged: boolean }[];
  jobs: JobRow[];
}

/** `/projects/:id/runs`: one page of runs, newest first, filtered by result and a search. */
export interface RunsPage {
  runs: RunRow[];
  /** Older runs match too. */
  more: boolean;
  /** The runs that match the search, by result, whatever the result filter. */
  counts: Partial<Record<RunResult, number>>;
}

export interface Check {
  /** The tester's ID for it (newer runs): changes and chapters name it. */
  id?: string;
  expect: string;
  observed: string;
  result: "pass" | "fail" | "blocked" | "not_applicable";
  proof?: string[];
  /** A failed check that fails the same way on the base branch: how the tester confirmed it. */
  pre_existing?: string;
  /** The check shows what the PR changes (the tester marked it focus). */
  focus?: boolean;
  /** For a blocked check: what the copy of the app lacked. */
  fix?: string;
  /** For a blocked check with a fix: whether the copy lacked part of its setup or data (newer runners). */
  gap?: "setup" | "data";
  /** A check of a feature flag the PR touches: its key, and the state the copy ran it in. */
  flag?: string;
  state?: "off" | "on";
  /** The same steps on the base branch without the PR (newer runs): what its tester saw and its screenshot. */
  before?: { observed: string; proof?: string[] };
  /** An extra browser check the tester added from an opted-in PDD Kit report. */
  pdd?: boolean;
  /** The part of its first screenshot that shows the result, [x, y, width, height] in the image's pixels (newer runs). */
  area?: [number, number, number, number];
}

/** One thing the PR changes for a user, in the tester's words, and the IDs of the checks that show it. */
export interface Change {
  title: string;
  detail?: string;
  checks?: string[];
}

/** Where a check of the change starts in `change.mp4` and its size cuts. */
export interface Chapter {
  id?: string;
  expect: string;
  ms: number;
}

export type PddState = "used" | "missing" | "unreadable" | "stale" | "changed";
export interface PddSource {
  state: PddState;
  file: string;
  origin: "commit" | "ci";
  usable: number;
  ignored: number;
}

/** A feature flag the PR touches: tested off and on, or why not. */
export interface FlagVerdict {
  flag: string;
  tested: boolean;
  how?: string;
  why?: string;
}

export interface Goal {
  /** `#12` (GitHub) or `ENG-123` (Linear or Jira). */
  issue: string;
  /** The issue's page; absent on runs from before issue links. */
  url?: string;
  goal: string;
  observed: string;
  result: "met" | "missed" | "blocked";
  proof?: string[];
}

/** An image of the PR text or a linked issue, as the tester judged it (src/verify/verdict.ts). */
export interface Reference {
  /** `reference-1.png`, a file of the run. */
  image: string;
  /** `PR`, or the issue's ref. */
  from?: string;
  target: boolean;
  why: string;
  observed: string;
  result?: "met" | "missed" | "blocked";
  proof?: string[];
}

export const STAGES = ["sandbox", "copy", "read", "checks", "verdict"] as const;
export type Stage = (typeof STAGES)[number];

/** Live progress of a running run (src/verify/progress.ts). */
export interface Progress {
  at: Partial<Record<Stage, string>>;
  attempt: number;
  sandboxDone?: string;
  checks: { expect: string; result: Check["result"] | null; active?: true; observed?: string; at?: string; started?: string; focus?: true; state?: "off" | "on" }[];
  now: { at: string; text: string }[];
  /** The chapters of the clip of the change, once it is made. */
  chapters?: Chapter[];
}

export interface RunSpan {
  id:number; attempt:number; phase:string; detail:string | null; started:number | null; ended:number | null;
  elapsed_ms:number | null; outcome:string | null; cache:string | null;
}
/** Another run of the same PR, for the notes on the run page. */
export interface RunBrief {
  id: number;
  head: string;
  status: RunRow["status"];
  outcome: Outcome | null;
  conflict: boolean;
  /** The base commit it was merged onto (newer servers). */
  base?: string;
}

/** The PR's other runs, as far as the run page needs them (newer servers; absent before). */
export interface RunHistory {
  /** The PR's newest run when it is newer than this one. */
  newest: RunBrief | null;
  /** The PR's other runs of the same head commit, newest first. */
  sameHead: RunBrief[];
  /** A fork's newest head that waits for a maintainer's `/gespann test`. */
  awaitingApproval: string | null;
}

/** A check the tester got through before it stopped, from a result that is not complete (newer runners). */
export interface PartialCheck {
  expect: string;
  result: Check["result"] | null;
  observed?: string;
}

/** A notice on a run that newer runners or servers may add: its kind decides where it goes; an unknown kind shows as a plain note. */
export interface RunNotice {
  kind: string;
  text: string;
}

/** The run's result as gespann judged the tester's report. */
export interface Judged {
  /** The worker's one decision about the run; absent on runs saved before it. */
  decision?: Decision;
  /** `headline`, `lead` and `changes` open the run page (newer runs); older runners wrote `changes` as plain lines. */
  verdict: { verdict: Outcome; summary: string; headline?: string; lead?: string; changes?: (Change | string)[]; checks: Check[]; goals?: Goal[]; references?: Reference[]; flags?: FlagVerdict[]; untestedFlags?: string[]; proof: string[] } | null;
  problems: string[];
  /** Screenshots that were valid in the sandbox but could not be shown later: the verdict stands. */
  proofWarnings?: string[];
  /** Plain notes on the result, such as a feature-flag scan that failed. */
  notes?: string[];
  notices?: RunNotice[];
  /** false when the tester stopped before it finished; `partialChecks` holds what it got through. */
  complete?: boolean;
  partialChecks?: PartialCheck[];
  access?: AccessUse[];
  data?: DataState[];
  pdd?: PddSource;
  /** Notes on feature flags that do not change the result (src/verify/verdict.ts). */
  flagNotes?: string[];
}

/** A configured proof check stopped this run before any browser test (src/verify/pdd.ts `proofStop`). */
export interface ProofStop {
  check: string;
  app: string;
  state: "failed" | "inconclusive";
  why?: "pending" | "missing" | "other app" | "ambiguous" | "unreadable" | "cancelled" | "timed out" | "skipped" | "neutral" | "stale" | "inconclusive";
}

/** A queued run waits for the configured proof check; `why` is its state at the last poll (src/verify/pdd.ts `ProofWait`). */
export interface ProofWait {
  check: string;
  app: string;
  why: NonNullable<ProofStop["why"]>;
}

export interface RunDetail extends RunRow {
  history?: RunHistory;
  /** Set when a proof check the recipe names stopped this run: no browser test ran. */
  proof_stop?: ProofStop;
  /** Set while the run waits for the proof check the saved recipe names, and the last wait line agrees. */
  proof_wait?: ProofWait;
  /** JSON list of the PR's other checks that failed before gespann could start. */
  ci_failed?: string | null;
  /** 1 when the PR changed its target branch after this run: the result no longer counts. */
  obsolete?: number;
  sizeVideoNotices?: string[];
  tracker_notice: string | null;
  spans: RunSpan[];
  timingPending: boolean;
  role: ProjectRole;
  publicationError?: string | null;
  /** Queued until the PR's other checks (CI) pass; it holds no sandbox meanwhile. */
  waitingForChecks: boolean;
  project: { id: number; repo: string; source?: string | null };
  verdict: Judged | null;
  /** A long-lived tester credential was inside the sandbox during this run, in one sentence (newer servers). */
  credential_note?: string | null;
  files: string[];
  token: string;
  progress: Progress | null;
  /** When the screenshots and recording were deleted. */
  media_cleared: string | null;
  /** Why media was cleared ("superseded" or "closed"). */
  media_cleared_reason?: "superseded" | "closed" | null;
  log: string;
}

export interface RepoGroup {
  account: string;
  installation: number;
  repos: { id: number; full_name: string; private: boolean; canAdd: boolean | null; project: number | null }[];
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api${path}`, {
    signal,
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    headers: { "x-gespann": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText);
  return json as T;
}

/**
 * The answer of an action, or the server's message when it refused, to show next to the button: a start
 * the server refuses (e.g. a fork PR that waits for a maintainer's `/gespann test <commit>`) must not look like nothing happened.
 */
export async function attempt<T>(call: Promise<T>): Promise<{ value: T; error?: undefined } | { value?: undefined; error: string }> {
  try {
    return { value: await call };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function ago(iso: string | null): string {
  if (!iso) return "–";
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Sandbox time for people: "45 s", "12 min", "3 h 05 min". */
export function hours(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}

export function duration(a: string | null, b: string | null): string {
  if (!a) return "–";
  const s = Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** One entry in a project's list of release notes. */
export interface ReleaseRow {
  id: number;
  start: string;
  end: string;
  title: string;
  features: number;
  published: string | null;
  created: string;
  /** The agent writes the text right now. */
  writing: boolean;
  /** Why the agent's last try failed. */
  error: string | null;
}

export interface ReleaseShot {
  file: string;
  caption: string;
}

export interface ReleaseFeature {
  pr: number;
  title: string;
  text: string;
  run: number;
  video: string | null;
  shots: ReleaseShot[];
}

export interface ReleaseContent {
  title: string;
  intro: string;
  features: ReleaseFeature[];
  others: { pr: number; title: string }[];
}

export interface ReleaseDetail {
  role: ProjectRole;
  id: number;
  project_id: number;
  start_day: string;
  end_day: string;
  instructions: string;
  published: string | null;
  updated: string;
  writing: boolean;
  error: string | null;
  content: ReleaseContent;
  project: { id: number; repo: string };
  agentReady: boolean;
  /** The public page, while published. */
  url: string | null;
}
