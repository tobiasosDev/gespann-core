import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context, Hono } from "hono";
import type { HostBlock } from "../verify/blocks.ts";
import { setHostBlocks } from "../verify/kits.ts";

/** What a module's routes get from the server to see who asks and what they may change. */
export interface ModuleHelpers {
  user(c: Context): ModuleUser | null;
  /**
   * The project with this id when the signed-in user holds `role` on it ("manage" unless set), checked like the
   * server's own project routes: fresh repository grants, failing closed for changes. Otherwise throws an error
   * the server answers with 401, 403, 404 or 503.
   */
  project(c: Context, id: string | number, role?: "read" | "run" | "manage"): Promise<{ id: number; repo: string }>;
  /** The projects the user holds `role` on ("manage" unless set), by their current repository grants, e.g. for a Settings list. */
  projects(userId: number, role?: "read" | "run" | "manage"): { id: number; repo: string }[];
}

/** A user as a server module sees it: the signed-in user, or the owner of a job's project. */
export interface ModuleUser {
  id: number;
  login: string;
}

export interface ModuleJob {
  jobId: number;
  kind: string;
  projectId: number;
  owner: ModuleUser;
  /** What the job's sandbox runs on: `linux` or `macos`. A module may price the two differently. */
  platform: "linux" | "macos";
  /** The project's repository, `owner/name`. */
  repo: string;
  /**
   * Whether that repository is private on GitHub. For `admit`, read from GitHub as the job asks (true when GitHub
   * does not answer); for `jobEnded`, the value last seen. A module may treat public repositories differently.
   */
  private: boolean;
}

export interface ModuleJobEnd extends ModuleJob {
  status: string;
  started: string;
  finished: string;
  /** From the job's start to its end, the same span Settings → Sandboxes counts as sandbox time. */
  seconds: number;
  /** The server has already checked for legacy sandbox starts when the interval list is empty. */
  sandboxIntervalsKnown?: boolean;
  /** Provider-confirmed ready times (Unix milliseconds) and monotonic time until work stopped.
   * For a legacy worker the interval spans the first journaled process to job end.
   * Null duration waives interrupted work. */
  sandboxIntervals: { readyMs: number; elapsedMs: number | null }[];
}

/** A finished run's outcome as `runEnded` gives it to a module; the same summary a project webhook sends (docs/webhooks.md). */
export interface ModuleRunEnd {
  projectId: number;
  /** The project's repository, `owner/name`. */
  repo: string;
  runId: number;
  outcome: "PASS" | "FAIL" | "BLOCKED" | "SKIP";
  pr: { number: number; title: string | null; url: string | null };
  /** The PR's head commit the run tested. */
  head: string;
  baseRef: string;
  checks: { passed: number; failed: number; blocked: number; notApplicable: number };
  /** What failed or was blocked, first things first; at most 10, each text at most 300 characters. Failures that also happen on the base branch are left out. */
  issues: { kind: string; text: string }[];
  runUrl: string;
}

/** A button in a summary or a table: it POSTs to `action` (a path under /api/) or opens `href` (https: or mailto: only). */
export interface SettingsButton {
  label: string;
  action?: string;
  href?: string;
  primary?: boolean;
  danger?: boolean;
}

/**
 * One line of a module's section on the Settings page. Text, meter, button, number and field lines that follow each other
 * share one bordered box; a summary and a table get a box of their own; a heading and a note stand outside any box.
 */
export type SettingsRow =
  | { kind: "text"; text: string; tone?: "muted" | "warn" | "bad" }
  /** A bar filled to `value` of `max`, with a line of text above it. */
  | { kind: "meter"; label: string; value: number; max: number }
  /** POSTs to `action` (a path under /api/). */
  | { kind: "button"; label: string; action: string; primary?: boolean; danger?: boolean }
  /** A number field; its button POSTs `{ [name]: number }` to `action` (a path under /api/). */
  | { kind: "number"; label: string; name: string; value: number; min?: number; max?: number; step?: number; prefix?: string; button: string; action: string }
  /**
   * An empty text field; its button POSTs `{ [name]: string }` to `action` (a path under /api/). Never prefilled, so
   * it suits a value the module keeps secret (a webhook address); the field empties once the action went through.
   */
  | { kind: "field"; label: string; name: string; placeholder?: string; type?: "text" | "url"; button: string; action: string }
  /** A box with a name in large type, a line under it, a button beside the name and a bar with a label left and right, e.g. the current plan. */
  | { kind: "summary"; title: string; text?: string; tone?: "warn" | "bad"; button?: SettingsButton; meter?: { value: number; max: number; label: string; aside?: string } }
  /** A table in a box, e.g. the plans to choose from. `current` shades a row; `tag` follows its first cell. */
  | { kind: "table"; columns: { label: string; align?: "right" }[]; rows: { cells: string[]; tag?: string; current?: boolean; button?: SettingsButton }[] }
  /** A title above the next box. */
  | { kind: "heading"; text: string }
  /** Small grey text under the box before it. */
  | { kind: "note"; text: string };

/**
 * A section on the Settings page, listed under Account. The page renders it with its own components; the module only
 * describes it. Its actions answer JSON: `{ redirect }` leaves for that URL, `{ error }` shows the
 * message under the section, anything else reloads it.
 */
export interface SettingsSection {
  /** Anchor on the Settings page: `/settings#<id>` opens this section. */
  id: string;
  title: string;
  description?: string;
  badge?: { text: string; tone?: "ok" | "bad" | "warn" | "info" | "muted" };
  rows: SettingsRow[];
}

/** Who came back from a module's sign-in. */
export interface SignInIdentity {
  /** The person's stable id at the provider. Never an email address: those change hands. */
  subject: string;
  email?: string | null;
}

/**
 * A way to sign in next to GitHub, such as Google, Microsoft or a company's SSO. gespann reads
 * repositories through the person's GitHub account, so the first sign-in links that account once
 * (through GitHub's sign-in); later sign-ins go straight in.
 */
export interface SignInMethod {
  /** In the sign-in URL, `/auth/with/<id>`: lowercase letters, digits and dashes. */
  id: string;
  /** Text of its button on the sign-in page, e.g. "Continue with Google or SSO". */
  label: string;
  /** Where the browser goes to sign in. The provider sends it back to `redirectUri` with `state` unchanged. */
  authorizeUrl(o: { redirectUri: string; state: string }): string | Promise<string>;
  /** Who came back to `redirectUri` with this query (`code`, `state`, …). Throws when the sign-in failed. */
  identify(o: { query: Record<string, string>; redirectUri: string }): Promise<SignInIdentity>;
}

/**
 * A step a module adds to the first-run checklist on Projects, after "Install the GitHub App", e.g. "Choose a plan".
 * It never holds up the steps after it.
 */
export interface FirstRunStep {
  /** Stable id: lowercase letters, digits and dashes. */
  id: string;
  title: string;
  /** One or two short sentences: what the step is for, shown while it is open. */
  text: string;
  /** Done shows a check and `doneText` (or `text`). */
  done: boolean;
  doneText?: string;
  /** The step's one action: a path on this instance, or an https: link. */
  action?: { label: string; href: string };
}

/**
 * What `SERVER_MODULE=<path>` adds to the server. Every part is optional: pages of its own, links to
 * them in the sidebar, sections on the Settings page, first-run steps, a support address, ways to sign in,
 * a say in whether a job starts, and a note when a job gave its sandbox back.
 */
export interface ServerModule {
  /** Name for logs. */
  readonly name: string;
  /** Mounts the module's routes. They come before the web app, so they win over its client routes. */
  // The module brings its own route types.
  routes?(app: Hono<any>, helpers: ModuleHelpers): void;
  /** Links in the sidebar, for signed-in users. A link to a page the module serves opens in the same tab. */
  readonly links?: { label: string; href: string }[];
  /** Cards on the Settings page for the signed-in user, above the instance's own. */
  settings?(user: ModuleUser): Promise<SettingsSection[]> | SettingsSection[];
  /** Ways to sign in next to GitHub, as buttons on the sign-in page. */
  readonly signIn?: SignInMethod[];
  /** Steps of its own in the first-run checklist for the signed-in user. If it throws, only its steps are missing. */
  firstRun?(user: ModuleUser): Promise<FirstRunStep[]> | FirstRunStep[];
  /** An email address for help, shown in the sidebar and on error pages. `SUPPORT_EMAIL` wins over it. */
  readonly support?: string;
  /** Building blocks of its own next to gespann's catalog, for every project's recipe (docs/kits.md). Unusable ones are left out and logged. */
  readonly blocks?: HostBlock[];
  /**
   * Before a job takes a sandbox. A string is the reason it does not start; it fails with that reason. A wait
   * puts the job back into the queue for `ms` (no sandbox time); it is asked again when it comes up next.
   */
  admit?(job: ModuleJob): Promise<string | AdmitWait | null> | string | AdmitWait | null;
  /** First provider-confirmed start, delivered at least once and possibly after jobEnded. */
  sandboxReady?(jobId: number, readyMs: number): Promise<void> | void;
  /** After a job ended and gave its sandbox back. Errors are logged, never fail the job. */
  jobEnded?(end: ModuleJobEnd): Promise<void> | void;
  /**
   * Once per run that ended with an outcome (PASS, FAIL, BLOCKED, SKIP), for a module that notifies people (chat,
   * tickets); also a run the PR's CI ended before any job ran. Not for runs without one (gespann broke off, merge
   * conflict, cancelled). Awaited for up to two minutes (jobs.ts RUN_ENDED_MS) before the run leaves the notice
   * queue, which holds at most 32 runs under way; the rest wait. At least once: after a restart in between it is
   * called again. Errors are logged, not retried.
   */
  runEnded?(end: ModuleRunEnd): Promise<void> | void;
  /**
   * At most this many jobs of the owner's projects run at once; null for no cap. Asked while the worker
   * picks the next job, so it must answer right away (no network). A job over the cap waits in the queue.
   */
  jobCap?(owner: ModuleUser): JobCap | null;
  /**
   * Queued jobs of owners with a higher number start first (default 0); among equals, the owner with fewer
   * running jobs goes first, then the oldest job. Asked like `jobCap`: right away, no network.
   */
  priority?(owner: ModuleUser): number;
  /**
   * A request failed with an unexpected error (HTTP 500), e.g. to report it to an error tracker. `route` is the
   * matched route pattern (`/proof/:token/*`), never the URL, which may carry a token. Must not throw or wait.
   */
  serverError?(err: Error, at: { route: string; user: ModuleUser | null }): void;
}

/** `admit`'s answer for a job that may start, but not yet. */
export interface AdmitWait {
  /** How long the job stays back in the queue, at least a second. */
  waitMs: number;
  /** One line for the job log, e.g. "the free tier's sandbox starts are used for this hour". */
  reason: string;
}

export const isWait = (a: unknown): a is AdmitWait =>
  !!a && typeof a === "object" && Number.isFinite((a as AdmitWait).waitMs) && (a as AdmitWait).waitMs > 0;

/** The module's priority for an owner; 0 when it has none or answers with something unusable. */
export function priorityFor(module: ServerModule | null | undefined, owner: ModuleUser): number {
  if (!module?.priority) return 0;
  try {
    const p = module.priority(owner);
    return Number.isInteger(p) ? p : 0;
  } catch (err) {
    console.error(JSON.stringify({ level: "error", at: `${module.name} priority`, owner: owner.login, message: err instanceof Error ? err.message : String(err) }));
    return 0;
  }
}

export interface JobCap {
  jobs: number;
  /** Shown next to the limit in Settings → Sandboxes, e.g. "your plan". */
  reason: string;
}

/** The module's cap for an owner; null when it has none or answers with something unusable. */
export function capFor(module: ServerModule | null | undefined, owner: ModuleUser): JobCap | null {
  if (!module?.jobCap) return null;
  try {
    const c = module.jobCap(owner);
    if (!c || !Number.isInteger(c.jobs) || c.jobs < 0) return null;
    return { jobs: c.jobs, reason: String(c.reason ?? "") };
  } catch (err) {
    console.error(JSON.stringify({ level: "error", at: `${module.name} jobCap`, owner: owner.login, message: err instanceof Error ? err.message : String(err) }));
    return null;
  }
}

/** A module named by `SERVER_MODULE` default-exports this. It gets the server's environment. */
export type ServerModuleFactory = (env: NodeJS.ProcessEnv) => ServerModule | Promise<ServerModule>;

export async function loadServerModule(path: string, env: NodeJS.ProcessEnv = process.env): Promise<ServerModule | null> {
  if (!path) return null;
  const file = resolve(path);
  const mod = (await import(pathToFileURL(file).href)) as { default?: ServerModuleFactory };
  if (typeof mod.default !== "function") throw new Error(`SERVER_MODULE ${file} has no default export function`);
  const m = await mod.default(env);
  if (!m || typeof m.name !== "string") throw new Error(`SERVER_MODULE ${file} returned no module with a name`);
  for (const problem of setHostBlocks(m.blocks)) console.error(JSON.stringify({ level: "error", at: `${m.name} blocks`, message: problem }));
  return m;
}

const STEP_ID = /^[a-z0-9-]{1,40}$/;
/** A path on this instance (not `//host`) or an https: URL. */
const safeHref = (h: unknown): h is string => typeof h === "string" && (/^\/(?![/\\])\S*$/.test(h) || /^https:\/\/[^\s]+$/.test(h));
const line = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** The module's first-run steps, without the malformed ones; [] when it has none or throws. */
export async function firstRunFor(module: ServerModule | null | undefined, user: ModuleUser): Promise<FirstRunStep[]> {
  if (!module?.firstRun) return [];
  try {
    const steps = await module.firstRun(user);
    if (!Array.isArray(steps)) return [];
    return steps.flatMap((s): FirstRunStep[] => {
      const id = line(s?.id, 40);
      const title = line(s?.title, 80);
      const text = line(s?.text, 400);
      if (!STEP_ID.test(id) || !title || !text) return [];
      const doneText = line(s.doneText, 400);
      const action = s.action && safeHref(s.action.href) && line(s.action.label, 60) ? { label: line(s.action.label, 60), href: s.action.href } : undefined;
      return [{ id, title, text, done: s.done === true, ...(doneText ? { doneText } : {}), ...(action ? { action } : {}) }];
    }).slice(0, 3);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", at: `${module.name} firstRun`, user: user.login, message: err instanceof Error ? err.message : String(err) }));
    return [];
  }
}

/** A plain email address, or null. */
export const supportEmail = (v: unknown): string | null => (typeof v === "string" && /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[a-z]{2,}$/i.test(v.trim()) ? v.trim() : null);
