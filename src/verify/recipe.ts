import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { useKit, type KitUse } from "./kits.ts";
import { PRESETS, type ProxySpec } from "./proxy.ts";

/**
 * `.gespann/verify.yml`: how to bring up a production-near copy of one PR and what the
 * tester needs to know about it. Every command runs with `sh -c` in the repo root and
 * these variables set:
 *
 *   GESPANN_PR, GESPANN_HEAD, GESPANN_BASE   the PR and the two commits under test
 *   GESPANN_RUN                              short id of this run (12 hex chars)
 *   GESPANN_WORK                             scratch dir the tester can read (fixtures, flag state, logs)
 *   GESPANN_OUT                              the tester's output dir (verdict.json, screenshots)
 *   GESPANN_ENV                              append `KEY=value` lines to pass values to later steps
 */
export interface Recipe {
  version: 1;
  trigger: Trigger;
  /** Minutes for setup. The orchestrator also uses it as the base tester budget. At most `recipeMaxMinutes()`. */
  timeout: number;
  /** What gespann changed in the recipe instead of refusing it, e.g. a timeout above the instance's maximum. */
  notes?: string[];
  /** Building blocks from gespann's catalog (src/verify/kits.ts): started first, before `setup`, removed at the end. */
  uses: KitUse[];
  /** Runs in order before anything else: install, build images, fetch fixtures. */
  setup: Step[];
  /** Background processes for the whole run (fakes, replay proxy). Stopped at the end. */
  services: Service[];
  /** Which feature flags the environment runs. Stdout is the tester's flag sheet. */
  flags?: Flags;
  env: Environment;
  /** Replayed provider answers. A request without a recording leaves a file in `misses`. */
  replay?: { misses: string };
  /** Scripted checks that run beside the tester on the same build. */
  alongside: Alongside[];
  login?: Login;
  /** Named data states the tester may load into the environment. */
  seeds: Seed[];
  /** Repo-relative file appended to the generic tester prompt. */
  prompt?: string;
  /** Optional advisory PDD Kit report/plan to mine for open browser-testable assumptions. */
  pdd?: PddConfig;
  /** Outside services the copy fakes; a key stored for one makes PRs that change its files use the real one. */
  access: Access[];
  /** Always runs at the end, after env.down, even when an earlier step failed. */
  cleanup: Step[];
}

/**
 * An outside service (a provider account, a Mac with Xcode) the copy stands in for with a fake. The
 * scripts use the real service when the variable `name` is set and the fake otherwise. gespann sets it
 * only when the project stored a key for it and the PR changes a file matching `paths`, the code that
 * talks to the service; every other PR runs against the fake (docs/access.md).
 */
export interface Access {
  /** The environment variable that carries the key: `MAC_PROVIDER_TOKEN`. */
  name: string;
  /** The service in a few words, as the run page and the Setup page name it: "Mac sandbox provider". */
  about: string;
  /** Repo-relative globs of the code that talks to the service. */
  paths: string[];
  /**
   * For an HTTP API: gespann's recording proxy stands in for the service instead of a fake of the
   * project's own. It replays recorded answers and asks the real service, with the stored key, for a
   * call it has none for (src/verify/proxy.ts). The app gets the proxy's address in `proxy.url` and a
   * placeholder in `name`, never the key.
   */
  proxy?: ProxySpec;
}

/** An access name: an environment variable of upper-case letters, digits and `_`, not one of gespann's own. */
export const ACCESS_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export interface Trigger {
  /** PR base branches. Empty: any. */
  branches: string[];
  /** A changed file matching one of these starts a run. */
  paths: string[];
  /** Changed files matching these never start a run (tests, docs). */
  ignore: string[];
  /** A PR with this label always runs. */
  label?: string;
}

export interface Step {
  name: string;
  run: string;
}

export interface Service extends Step {
  /** Polled every second until it exits 0. It may append to $GESPANN_ENV, e.g. the service's URL. */
  ready?: string;
  /** Seconds to wait for `ready`. */
  readyTimeout: number;
}

export interface Flags {
  run: string;
  /** Page where the tester switches a flag, to test both states. */
  admin?: string;
  /**
   * Command that switches one flag on the running copy, run in the repo checkout with GESPANN_FLAG
   * (the key) and GESPANN_FLAG_STATE (`on` or `off`), e.g. for a flag read from the environment that
   * needs a restart. Exits 0 once the copy runs in that state.
   */
  switch?: string;
}

export interface Environment {
  up: string;
  down: string;
  /** Base URL of the app under test; `$VAR` refers to $GESPANN_ENV or the process environment. */
  url: string;
  /** Other test origins that readiness requests may follow redirects to. */
  origins?: string[];
  /** Override the entry liveness probe with a health endpoint, or disable it. */
  entryProbe?: string | false;
  /** Named health endpoints to check before testing. */
  readiness?: { name: string; url: string | false }[];
  /** Exercise a seeded login and representative flow when validating a recipe. */
  validate?: Step;
}

export interface Alongside extends Step {
  /** File in $GESPANN_WORK the tester reads for the result. */
  output?: string;
  /** A non-zero exit fails the run, whatever the tester found. */
  required: boolean;
}

export interface Login {
  path?: string;
  user: string;
  password: string;
  note?: string;
}

export interface Seed {
  name: string;
  run: string;
  about: string;
}

/** Opt-in GitHub check-run proof gate that must succeed before starting a hosted acceptance run. */
export interface PddCheckConfig {
  /** Exact GitHub check-run job name (1–100 chars, no control characters or newlines). */
  name: string;
  /** Trusted GitHub App slug (default `github-actions`). */
  app: string;
}

/** Opt-in PDD Kit config: optional advisory Markdown report/plan and/or pre-sandbox GitHub proof check. */
export interface PddConfig {
  /** Repo-relative path under `plans/` or `research/` (`.md`/`.markdown`), read from the Git HEAD blob. */
  report?: string;
  /** Fixed Markdown file name in `$GESPANN_WORK` (no path), bound to the exact tested Git tree. */
  ci?: string;
  /** Optional 40-char hex Git tree SHA pin to detect stale reports. */
  tree?: string;
  /** Optional GitHub check-run proof gate read only from the project's saved recipe. */
  check?: PddCheckConfig;
}

/** Default trusted GitHub App slug for `pdd.check`. */
export const PDD_DEFAULT_CHECK_APP = "github-actions";
/** Maximum character length for a `pdd.check` job name. */
export const PDD_MAX_CHECK_NAME = 100;
/** Valid GitHub App slug for `pdd.check.app`. */
export const PDD_CHECK_APP_RE = /^[a-z0-9-]{1,39}$/;

/** Maximum UTF-8 byte length for a repo-relative PDD Kit report path. */
export const PDD_MAX_REPORT_PATH = 256;
/** Maximum UTF-8 byte length for a CI PDD Kit file name in `$GESPANN_WORK` (leaving room for `.tree`). */
export const PDD_MAX_CI_FILE = 128;

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const SHA40_RE = /^[0-9a-f]{40}$/i;

/** True when `name` is a safe GitHub check-run job name (1–100 chars, no control characters or newlines). */
export function isValidPddCheckName(name: string): boolean {
  return name.length >= 1 && name.length <= PDD_MAX_CHECK_NAME && name.trim().length > 0 && !CONTROL_RE.test(name);
}

/** True when `app` is a valid GitHub App slug (`^[a-z0-9-]{1,39}$`). */
export function isValidPddCheckApp(app: string): boolean {
  return PDD_CHECK_APP_RE.test(app);
}

/** True when `pdd` configures an advisory report (`report` or `ci`), not just a `check` gate. */
export function hasPddReport(config: PddConfig | undefined): config is PddConfig {
  return Boolean(config && (config.report || config.ci));
}

/** Reads `pdd.check` from a saved project recipe; returns null if unset or unreadable. */
export function recipePddCheck(recipe: string | null | undefined): PddCheckConfig | null {
  if (!recipe) return null;
  try {
    return parseRecipe(recipe).pdd?.check ?? null;
  } catch {
    return null;
  }
}

/** True when `path` is a safe repo-relative Markdown path under `plans/` or `research/`. */
export function isValidPddReportPath(path: string): boolean {
  if (!path || Buffer.byteLength(path, "utf8") > PDD_MAX_REPORT_PATH || CONTROL_RE.test(path) || path.includes("\\") || path.startsWith("/")) return false;
  if (!/^(plans|research)\//.test(path)) return false;
  if (!MARKDOWN_EXT_RE.test(path)) return false;
  const parts = path.split("/");
  return parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/** True when `name` is a safe plain Markdown file name in `$GESPANN_WORK`. */
export function isValidPddCiFile(name: string): boolean {
  if (!name || Buffer.byteLength(name, "utf8") > PDD_MAX_CI_FILE || CONTROL_RE.test(name) || name.includes("/") || name.includes("\\") || name.startsWith(".")) return false;
  return MARKDOWN_EXT_RE.test(name);
}

export class RecipeError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid recipe:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.problems = problems;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads one mapping and collects every problem instead of stopping at the first. */
class Reader {
  private readonly o: Obj;
  private readonly at: string;
  private readonly problems: string[];
  constructor(o: Obj, at: string, problems: string[]) {
    this.o = o;
    this.at = at;
    this.problems = problems;
  }

  /** The same mapping, reporting into `problems`. */
  withProblems(problems: string[]): Reader {
    return new Reader(this.o, this.at, problems);
  }

  path(k: string): string {
    return this.at ? `${this.at}.${k}` : k;
  }

  str(k: string, required: true): string;
  str(k: string, required?: false): string | undefined;
  str(k: string, required = false): string | undefined {
    const v = this.o[k];
    if (v === undefined || v === null) {
      if (required) this.problems.push(`${this.path(k)}: required`);
      return required ? "" : undefined;
    }
    if (typeof v !== "string" || !v.trim()) {
      this.problems.push(`${this.path(k)}: must be a non-empty string`);
      return required ? "" : undefined;
    }
    return v;
  }

  num(k: string, fallback: number): number {
    const v = this.o[k];
    if (v === undefined) return fallback;
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      this.problems.push(`${this.path(k)}: must be a positive number`);
      return fallback;
    }
    return v;
  }

  bool(k: string, fallback: boolean): boolean {
    const v = this.o[k];
    if (v === undefined) return fallback;
    if (typeof v !== "boolean") {
      this.problems.push(`${this.path(k)}: must be true or false`);
      return fallback;
    }
    return v;
  }

  strings(k: string): string[] {
    const v = this.o[k];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
      this.problems.push(`${this.path(k)}: must be a list of strings`);
      return [];
    }
    return v as string[];
  }

  value(k: string): unknown {
    return this.o[k];
  }

  obj(k: string, required = false): Reader | undefined {
    const v = this.o[k];
    if (v === undefined || v === null) {
      if (required) this.problems.push(`${this.path(k)}: required`);
      return undefined;
    }
    if (!isObj(v)) {
      this.problems.push(`${this.path(k)}: must be a mapping`);
      return undefined;
    }
    return new Reader(v, this.path(k), this.problems);
  }

  /** Reports every field not in `allowed`: a typo must not silently drop a setting. */
  fields(allowed: string[]): this {
    for (const k of Object.keys(this.o)) if (!allowed.includes(k)) this.problems.push(`${this.path(k)}: unknown field`);
    return this;
  }

  list(k: string): Reader[] {
    const v = this.o[k];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      this.problems.push(`${this.path(k)}: must be a list`);
      return [];
    }
    return v.flatMap((x, i) => {
      if (isObj(x)) return [new Reader(x, `${this.path(k)}[${i}]`, this.problems)];
      this.problems.push(`${this.path(k)}[${i}]: must be a mapping`);
      return [];
    });
  }
}

function step(r: Reader, extra: string[] = []): Step {
  r.fields(["name", "run", ...extra]);
  return { name: r.str("name", true), run: r.str("run", true) };
}

/**
 * `proxy: anthropic` (a preset) or a mapping: `upstream`, `url` and `auth`, or a `preset` that fills
 * them, plus `recordings`, `ready`, `live`, `budget`, `ignore`.
 */
function proxySpec(a: Reader, problems: string[]): ProxySpec | undefined {
  const at = a.path("proxy");
  const v = a.value("proxy");
  if (v === undefined) return undefined;
  if (v === null || v === "") {
    problems.push(`${at}: empty; a preset such as anthropic, or a mapping`);
    return undefined;
  }
  const known = Object.keys(PRESETS).join(", ");
  if (typeof v === "string") {
    const p = PRESETS[v];
    if (!p) problems.push(`${at}: unknown preset "${v}"; known: ${known}`);
    return p ? { ...p, live: "miss", budget: 50, ignore: [] } : undefined;
  }
  const r = a.obj("proxy");
  if (!r) return undefined;
  r.fields(["preset", "upstream", "url", "auth", "recordings", "ready", "live", "budget", "ignore"]);
  const presetName = r.str("preset");
  const preset = presetName ? PRESETS[presetName] : undefined;
  if (presetName && !preset) problems.push(`${at}.preset: unknown preset "${presetName}"; known: ${known}`);
  const upstream = r.str("upstream") ?? preset?.upstream;
  const url = r.str("url") ?? preset?.url;
  const auth = r.str("auth") ?? preset?.auth;
  if (!upstream) problems.push(`${at}.upstream: required (the provider's base address), or a preset`);
  else if (!/^https?:\/\/[^/\s]+/.test(upstream)) problems.push(`${at}.upstream: an http(s):// address`);
  if (!url) problems.push(`${at}.url: required (the variable the app reads for the provider's address), or a preset`);
  else if (!ACCESS_NAME_RE.test(url) || url.startsWith("GESPANN_")) problems.push(`${at}.url: an environment variable in upper case, not starting with GESPANN_`);
  if (!auth) problems.push(`${at}.auth: required (bearer, or the header that carries the key), or a preset`);
  else if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(auth)) problems.push(`${at}.auth: bearer, or a header name such as x-api-key`);
  const recordings = r.str("recordings");
  const ready = r.str("ready");
  if (recordings && (recordings.startsWith("/") || recordings.split("/").includes(".."))) problems.push(`${at}.recordings: a repo-relative directory`);
  const live = r.str("live") ?? "miss";
  if (live !== "miss" && live !== "never") problems.push(`${at}.live: miss or never`);
  return {
    upstream: upstream ?? "",
    url: url ?? "",
    auth: auth ?? "",
    ...(recordings ? { recordings } : {}),
    ...(ready ? { ready } : {}),
    live: live === "never" ? "never" : "miss",
    budget: Math.floor(r.num("budget", 50)),
    ignore: r.strings("ignore"),
  };
}

/**
 * `uses`: a list of building block names, or single-key mappings with the block's options:
 * `- postgres` or `- postgres: { version: 16, seed: db/seed.sql }`.
 */
function kitUses(v: unknown, problems: string[]): KitUse[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) {
    problems.push("uses: must be a list of building blocks");
    return [];
  }
  const out: KitUse[] = [];
  v.forEach((x, i) => {
    const at = `uses[${i}]`;
    let name: string;
    let options: Record<string, unknown> = {};
    if (typeof x === "string" && x.trim()) name = x.trim();
    else if (isObj(x) && Object.keys(x).length === 1) {
      name = Object.keys(x)[0] as string;
      const o = x[name];
      if (o !== null && !isObj(o)) {
        problems.push(`${at}.${name}: options must be a mapping`);
        return;
      }
      options = o ?? {};
    } else {
      problems.push(`${at}: a building block's name, or one name with its options`);
      return;
    }
    if (out.some((u) => u.kit === name)) {
      problems.push(`${at}: ${name} is used twice`);
      return;
    }
    const u = useKit(name, options, `${at}.${name}`);
    if (Array.isArray(u)) problems.push(...u);
    else out.push(u);
  });
  return out;
}

/** Basename for the log and exit marker of a named background step. */
export const stepFileName = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, "-");

function accessEntry(a: Reader, problems: string[]): Access {
  a.fields(["name", "about", "paths", "proxy"]);
  const name = a.str("name", true);
  if (name && (!ACCESS_NAME_RE.test(name) || name.startsWith("GESPANN_"))) problems.push(`${a.path("name")}: an environment variable in upper case (A-Z, 0-9, _), not starting with GESPANN_`);
  const paths = a.strings("paths");
  if (!paths.length) problems.push(`${a.path("paths")}: needs the files of the code that talks to the service, or no PR would get the key`);
  const proxy = proxySpec(a, problems);
  return { name, about: a.str("about", true), paths, ...(proxy ? { proxy } : {}) };
}

function accessListProblems(list: Access[]): string[] {
  const problems: string[] = [];
  const access = list.map((a) => a.name).filter(Boolean);
  for (const n of new Set(access.filter((n, i) => access.indexOf(n) !== i))) problems.push(`access "${n}" is listed twice`);
  const urls = list.flatMap((a) => (a.proxy?.url ? [a.proxy.url] : []));
  for (const n of new Set(urls.filter((n, i) => urls.indexOf(n) !== i))) problems.push(`proxy url "${n}" is used by two services`);
  for (const n of new Set(urls.filter((n) => access.includes(n)))) problems.push(`proxy url "${n}" is also the name of a key`);
  return problems;
}

/**
 * Only the `access` part of a recipe, as the server reads a committed or saved one to decide which keys a run
 * gets. Every field outside `access` is ignored: the runner may be newer than the server, and a recipe with a
 * field this version does not know decides exactly like the same recipe without it. An entry with a field or
 * preset this version does not know grants nothing: it is left out and listed in `ignored`. Throws RecipeError
 * when the YAML or the access part itself cannot be read.
 */
export function parseAccess(text: string): { access: Access[]; ignored: { name: string; about: string; paths: string[]; problem: string }[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new RecipeError([`not valid YAML: ${(err as Error).message}`]);
  }
  if (!isObj(raw)) throw new RecipeError(["the recipe must be a mapping"]);
  const problems: string[] = [];
  const entries = new Reader(raw, "", problems).list("access");
  const access: Access[] = [];
  const ignored: { name: string; about: string; paths: string[]; problem: string }[] = [];
  for (const entry of entries) {
    const own: string[] = [];
    const a = accessEntry(entry.withProblems(own), own);
    const unknown = own.find((p) => /: unknown (field|preset)/.test(p));
    if (unknown) ignored.push({ name: a.name, about: a.about, paths: a.paths, problem: unknown });
    else if (own.length) problems.push(...own);
    else access.push(a);
  }
  problems.push(...accessListProblems(access));
  if (problems.length) throw new RecipeError(problems);
  return { access, ignored };
}

/** The default for `RECIPE_MAX_MINUTES`: the longest `timeout` a recipe may set. */
export const RECIPE_MAX_MINUTES = 120;

/** `RECIPE_MAX_MINUTES`: the longest `timeout` this instance allows, in minutes (default 120). */
export function recipeMaxMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RECIPE_MAX_MINUTES?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : RECIPE_MAX_MINUTES;
}

function pddCheckSpec(r: Reader, problems: string[]): PddCheckConfig | undefined {
  const v = r.value("check");
  if (v === undefined) return undefined;
  if (v === null || v === "") {
    problems.push("pdd.check: empty; a GitHub check-run name or a mapping { name, app? }");
    return undefined;
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (CONTROL_RE.test(v) || !isValidPddCheckName(trimmed)) {
      problems.push(`pdd.check: must be 1–${PDD_MAX_CHECK_NAME} characters with no newlines or control characters`);
      return undefined;
    }
    return { name: trimmed, app: PDD_DEFAULT_CHECK_APP };
  }
  const c = r.obj("check");
  if (!c) return undefined;
  c.fields(["name", "app"]);
  const nameRaw = c.str("name", true);
  const name = nameRaw.trim();
  if (nameRaw && (CONTROL_RE.test(nameRaw) || !isValidPddCheckName(name))) {
    problems.push(`pdd.check.name: must be 1–${PDD_MAX_CHECK_NAME} characters with no newlines or control characters`);
  }
  const appRaw = c.str("app");
  if (appRaw !== undefined && !isValidPddCheckApp(appRaw)) {
    problems.push("pdd.check.app: must be a GitHub App slug (1–39 lowercase letters, digits or hyphens)");
  }
  const app = appRaw ?? PDD_DEFAULT_CHECK_APP;
  return name ? { name, app } : undefined;
}

function pddSpec(top: Reader, problems: string[]): PddConfig | undefined {
  const v = top.value("pdd");
  if (v === undefined) return undefined;
  if (v === null || v === "") {
    problems.push("pdd: empty; a plans/ or research/ Markdown path, or a mapping");
    return undefined;
  }
  if (typeof v === "string") {
    const report = v.trim();
    if (!isValidPddReportPath(report)) problems.push("pdd: must be a repo-relative Markdown path under plans/ or research/");
    return { report };
  }
  const r = top.obj("pdd");
  if (!r) return undefined;
  r.fields(["report", "ci", "tree", "check"]);
  const report = r.str("report")?.trim();
  const ci = r.str("ci")?.trim();
  const treeRaw = r.str("tree")?.trim();
  const check = pddCheckSpec(r, problems);
  if (report && !isValidPddReportPath(report)) problems.push("pdd.report: must be a repo-relative Markdown path under plans/ or research/");
  if (ci && !isValidPddCiFile(ci)) problems.push("pdd.ci: a Markdown file name in $GESPANN_WORK, no path");
  if (!report && !ci && !check && r.value("check") === undefined) problems.push("pdd: set report, ci or check");
  if (report && ci) problems.push("pdd: set either report or ci, not both");
  let tree: string | undefined;
  if (treeRaw) {
    if (!report && !ci) problems.push("pdd.tree: requires report or ci");
    else if (!SHA40_RE.test(treeRaw)) problems.push("pdd.tree: must be a 40-character hexadecimal Git tree SHA");
    else tree = treeRaw.toLowerCase();
  }
  return { ...(report ? { report } : {}), ...(ci ? { ci } : {}), ...(tree ? { tree } : {}), ...(check ? { check } : {}) };
}

export function parseRecipe(text: string, maxMinutes = recipeMaxMinutes()): Recipe {
  const problems: string[] = [];
  const notes: string[] = [];
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new RecipeError([`not valid YAML: ${(err as Error).message}`]);
  }
  if (!isObj(raw)) throw new RecipeError(["the recipe must be a mapping"]);
  const top = new Reader(raw, "", problems).fields(["version", "trigger", "timeout", "mode", "uses", "setup", "services", "flags", "env", "replay", "alongside", "login", "seeds", "prompt", "pdd", "access", "cleanup"]);

  if (raw.version !== 1) problems.push("version: must be 1");
  // `mode` is read no more: whether a FAIL blocks the merge is the project's merge gate, switched on
  // the project page. Recipes that still carry it stay valid.

  const t = top.obj("trigger", true)?.fields(["branches", "paths", "ignore", "label"]);
  const trigger: Trigger = { branches: t?.strings("branches") ?? [], paths: t?.strings("paths") ?? [], ignore: t?.strings("ignore") ?? [] };
  const label = t?.str("label");
  if (label) trigger.label = label;
  if (t && trigger.paths.length === 0 && !label) problems.push("trigger: needs paths or a label, or no PR would ever run");

  const e = top.obj("env", true)?.fields(["up", "down", "url", "origins", "entryProbe", "readiness", "validate"]);
  const entryProbe = e?.value("entryProbe") === false ? false : e?.str("entryProbe");
  const validation = e?.obj("validate");
  const readiness = e?.list("readiness").map((check) => {
    check.fields(["name", "url"]);
    return { name: check.str("name", true), url: check.value("url") === false ? false as const : check.str("url", true) };
  }) ?? [];
  const checkNames = new Set(["env.url"]);
  for (const { name } of readiness) {
    if (!name) continue;
    if (checkNames.has(name)) problems.push(`env.readiness: duplicate check name "${name}"`);
    checkNames.add(name);
  }
  const origins = e?.strings("origins") ?? [];
  const env: Environment = {
    up: e?.str("up", true) ?? "",
    down: e?.str("down", true) ?? "",
    url: e?.str("url", true) ?? "",
    ...(origins.length ? { origins } : {}),
    ...(entryProbe !== undefined ? { entryProbe } : {}),
    ...(readiness.length ? { readiness } : {}),
    ...(validation ? { validate: step(validation) } : {}),
  };

  const services = top.list("services").map((s) => {
    const base = step(s, ["ready", "readyTimeout"]);
    const ready = s.str("ready");
    return { ...base, ...(ready ? { ready } : {}), readyTimeout: s.num("readyTimeout", 60) };
  });

  const alongside = top.list("alongside").map((a) => {
    const base = step(a, ["output", "required"]);
    const output = a.str("output");
    if (output && (output.includes("/") || output.startsWith("."))) problems.push(`${a.path("output")}: a file name in $GESPANN_WORK, no path`);
    return { ...base, ...(output ? { output } : {}), required: a.bool("required", true) };
  });

  const seeds = top.list("seeds").map((s) => ({ ...step(s, ["about"]), about: s.str("about", true) }));
  const uses = kitUses(top.value("uses"), problems);
  const names = [...services, ...alongside, ...seeds].map((x) => x.name);
  for (const n of new Set(names.filter((n, i) => n && names.indexOf(n) !== i))) problems.push(`name "${n}" is used twice`);

  const recipe: Recipe = {
    version: 1,
    trigger,
    timeout: top.num("timeout", 25),
    uses,
    setup: top.list("setup").map((s) => step(s)),
    services,
    env,
    alongside,
    seeds,
    access: top.list("access").map((a) => accessEntry(a, problems)),
    cleanup: top.list("cleanup").map((s) => step(s)),
  };
  if (recipe.timeout > maxMinutes) {
    notes.push(`timeout: ${recipe.timeout} minutes is more than this instance allows; gespann uses ${maxMinutes} (RECIPE_MAX_MINUTES)`);
    recipe.timeout = maxMinutes;
  }
  if (notes.length) recipe.notes = notes;
  problems.push(...accessListProblems(recipe.access));
  const access = recipe.access.map((a) => a.name).filter(Boolean);
  const urls = recipe.access.flatMap((a) => (a.proxy?.url ? [a.proxy.url] : []));

  const provided = uses.flatMap((u) => u.provides);
  for (const n of new Set(provided.filter((n, i) => provided.indexOf(n) !== i))) problems.push(`uses: two building blocks set ${n}`);
  for (const n of new Set(provided.filter((n) => access.includes(n) || urls.includes(n)))) problems.push(`uses: ${n} is set by a building block and listed in access`);

  const f = top.obj("flags")?.fields(["run", "admin", "switch"]);
  if (f) {
    const admin = f.str("admin");
    const sw = f.str("switch");
    recipe.flags = { run: f.str("run", true), ...(admin ? { admin } : {}), ...(sw ? { switch: sw } : {}) };
  }
  const rp = top.obj("replay")?.fields(["misses"]);
  if (rp) recipe.replay = { misses: rp.str("misses", true) };
  const l = top.obj("login")?.fields(["path", "user", "password", "note"]);
  if (l) {
    const path = l.str("path");
    const note = l.str("note");
    recipe.login = { user: l.str("user", true), password: l.str("password", true), ...(path ? { path } : {}), ...(note ? { note } : {}) };
  }
  const prompt = top.str("prompt");
  if (prompt) {
    if (prompt.startsWith("/") || prompt.split("/").includes("..")) problems.push("prompt: a repo-relative path");
    recipe.prompt = prompt;
  }
  const pdd = pddSpec(top, problems);
  if (pdd) recipe.pdd = pdd;

  if (problems.length) throw new RecipeError(problems);
  return recipe;
}

export const RECIPE_PATH = ".gespann/verify.yml";

export function loadRecipe(file: string): Recipe {
  return parseRecipe(readFileSync(file, "utf8"));
}

/**
 * `gespann verify recipe`: one JSON line for the orchestrator, the recipe's timeout (minutes, at most
 * `RECIPE_MAX_MINUTES`), prompt addendum and what gespann changed (`notes`), or why the file is no valid recipe.
 */
export function recipeLine(file: string, startupOriginal?: string): string {
  try {
    const r = loadRecipe(file);
    if (startupOriginal) checkStartupRepair(loadRecipe(startupOriginal), r);
    return JSON.stringify({ ok: true, timeout: r.timeout, prompt: r.prompt ?? null, ...(r.notes ? { notes: r.notes } : {}), ...(startupOriginal && { startupChecked: true }) });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** A startup fix can change how the copy starts. It cannot redefine the test to pass it. */
function checkStartupRepair(before: Recipe, after: Recipe): void {
  for (const field of ["trigger", "access", "alongside", "prompt", "pdd"] as const) {
    if (!isDeepStrictEqual(before[field], after[field])) throw new Error(`startup repair changed ${field}`);
  }
  if (!isDeepStrictEqual(before.env.validate, after.env.validate)) throw new Error("startup repair changed env.validate");
  if (before.flags && (!after.flags || (before.flags.switch && !after.flags.switch) || (before.flags.admin && !after.flags.admin))) throw new Error("startup repair removed feature flag coverage");
  if (before.env.entryProbe !== false && after.env.entryProbe === false) throw new Error("startup repair disabled the entry probe");
  for (const probe of before.env.readiness ?? []) {
    if (probe.url && !after.env.readiness?.some(p => p.name === probe.name && p.url)) throw new Error(`startup repair disabled readiness check "${probe.name}"`);
  }
  for (const block of before.uses) {
    if (!after.uses.some(b => b.kit === block.kit)) throw new Error(`startup repair removed building block "${block.kit}"`);
  }
  for (const field of ["setup", "services", "cleanup"] as const) {
    for (const step of before[field]) {
      if (!after[field].some(s => s.name === step.name)) throw new Error(`startup repair removed ${field} step "${step.name}"`);
    }
  }
  for (const service of before.services) {
    if (service.ready && !after.services.some(s => s.name === service.name && s.ready)) throw new Error(`startup repair removed the ready check for "${service.name}"`);
  }
}
