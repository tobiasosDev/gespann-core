import { randomBytes } from "node:crypto";
import { localSpan, snapshotTimings } from "./timings.ts";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { filterEvidence, outputFilter } from "./output.ts";
import { matchesAny } from "../glob.ts";
import { accessUses, proxyMode, type AccessPolicy } from "./access.ts";
export { accessUses, proxyMode, FORK_WHY } from "./access.ts";
import { DIFF_LINES, FLAG_CHANGES } from "./flags.ts";
import { referenceImages } from "./prompt.ts";
import { adjustedKind, judge, SETTLED, type AccessUse, type Check, type DataState, type Judged, type PddSource } from "./verdict.ts";
import { loadPdd, PDD_FILE, pddConfigFile, readPddState } from "./pdd.ts";
import { readUncovered } from "./blocks.ts";
import { KITS_FILE, type KitUse } from "./kits.ts";
import { readMeasured } from "./measure.ts";
import { httpUrl, probe, probeUrl, tcpUrl, READINESS_MS, type PrepareFailure, type ProbeMode } from "./readiness.ts";
import { hasPddReport, stepFileName, type Access, type Recipe, type Service, type Step } from "./recipe.ts";
import { PLACEHOLDER, type ProxyConfig, readStats } from "./proxy.ts";
import { cutSizes, MIRROR_LAYOUT, removeStaleSizeCrops } from "./sizes.ts";
import type { Viewport } from "./viewports.ts";

/**
 * Runs a recipe on the machine that hosts the copy (a sandbox or a CI runner), in two
 * halves around the tester: `prepare` brings the copy up and leaves services and alongside
 * checks running; `finish` waits for them, judges verdict.json and always tears down.
 */
export interface RunContext {
  /** Repo checkout at the commit under test; every command runs here. */
  root: string;
  recipeFile: string;
  pr: string;
  head: string;
  base: string;
  run: string;
  /** Scratch dir for this run; the tester may read it. */
  work: string;
  /** The tester's output dir. */
  out: string;
  /** First attempt's run directory, supplied only when retrying after a repair. */
  previousAttempt?: string;
}

/** `piped`: started by `background`. Its leader is the command itself; its log readers share the group, run as `LOG_READER`, and outlive it by a moment. */
interface ProcessGroup { name: string; pid: number; piped?: boolean }

/** Only required processes are watched for startup failures. Teardown tracks all groups. */
interface WatchedService { name: string; child: ChildProcess; proxyLog?: string }

interface State {
  services: ProcessGroup[];
  active?: ProcessGroup;
  alongside: { name: string; pid: number; statusFile: string; required: boolean; output?: string; stopped?: boolean }[];
  url?: string;
  upDone?: boolean;
  tornDown?: boolean;
  prepareFailure?: PrepareFailure;
}

export interface Prepared {
  ok: boolean;
  url?: string;
  /** The mirror page that shows the copy at every screen size at once (two sizes or more). */
  mirror?: string;
  error?: string;
  prepareFailure?: PrepareFailure;
  accessNotice?: string;
}

export interface Finished {
  judged: Judged;
  alongside: { name: string; exit: number | null; required: boolean }[];
  /** PASS/SKIP of the tester can still fail the run when a required alongside check failed. */
  outcome: Judged["outcome"];
  teardownErrors: string[];
  prepareFailure?: PrepareFailure;
}

const stateFile = (ctx: RunContext) => join(ctx.work, "state.json");
const preparedFile = (ctx: RunContext) => join(ctx.work, "prepared.json");
const envFile = (ctx: RunContext) => join(ctx.work, "env");
const logFile = (ctx: RunContext) => join(ctx.work, "run.log");

function log(ctx: RunContext, line: string): void {
  appendFileSync(logFile(ctx), `${new Date().toISOString()} ${scrub(line)}\n`);
}

export const ACCESS_FILE = "access.json";
/** The data states `prepare --data` set up, read from `data.json` next to the script. */
export const DATA_FILE = "data.json";

/** The recipe's outside services, for this process. */
let serviceVariables: Record<string, string | undefined> = {};
/** Keys this prepare hands to the recipe's commands, by variable; they never reach a file. */
let keyEnv: Record<string, string> = {};

/** Command output with every key handed out replaced, before it reaches a log the tester or a user reads. */
let scrub = outputFilter();
let outputSeed = "";

/**
 * Read and consume the managed grant or a standalone CI key map. Without a file, CI supplies
 * the named keys in the environment.
 */
export function takeKeys(file: string | undefined, names: string[], environ: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return readRunKeys(file, names, environ).keys;
}

/**
 * Current workers send the approved plan and its keys, or an explicit keyless decision.
 * Previous workers send a plain map, which retains its original semantics.
 */
function readRunKeys(file: string | undefined, names: string[], environ = process.env): { keys: Record<string, string>; policy?: AccessPolicy; legacy?: boolean } {
  let values: Record<string, unknown> = environ;
  let policy: AccessPolicy | undefined;
  let legacy = false;
  if (file !== undefined) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"));
      if (raw?.policy) {
        policy = raw.policy as AccessPolicy;
        names = policy.grant;
        values = raw.keys;
      } else if (raw?.noStoredKeys === true) {
        values = {};
      } else {
        values = raw ?? {};
        legacy = !!raw && typeof raw === "object" && !Array.isArray(raw);
      }
    } catch {
      values = {};
    } finally {
      rmSync(file, { force: true });
    }
  }
  const keys: Record<string, string> = {};
  for (const n of names) {
    const v = values?.[n];
    if (typeof v === "string" && v) keys[n] = v;
  }
  return { keys, policy, ...(legacy ? { legacy } : {}) };
}

/** Files the PR changes (`base...head`); null when git cannot tell. */
export function changedFiles(root: string, base: string, head: string): string[] | null {
  // NUL-separated: git would quote unusual names line by line.
  const r = spawnSync("git", ["-C", root, "diff", "--name-only", "--no-renames", "-z", `${base}...${head}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return r.status === 0 ? r.stdout.split("\0").filter(Boolean) : null;
}

/**
 * Sets what this process's commands see of the outside services: the keys `prepare` decided to hand out
 * (`real` in access.json) and no variable for the others. A later process (finish, a flag switch) has
 * no orchestrator file any more; it finds keys only in its own environment, as a CI runner sets them.
 */
function useAccess(ctx: RunContext, r: Recipe, keys: Record<string, string>, proposed: Access[] = []): void {
  serviceVariables = Object.fromEntries([
    ...proposed.filter((a) => !r.access.some((entry) => entry.proxy?.url === a.name)).map((a) => [a.name, undefined]),
    ...r.access.map((a) => [a.name, a.proxy ? PLACEHOLDER : undefined]),
  ]);
  const real = new Set(readAccess(ctx.work).filter((a) => a.real).map((a) => a.name));
  const proxied = new Set(r.access.filter((a) => a.proxy).map((a) => a.name));
  keyEnv = Object.fromEntries(Object.entries(keys).filter(([n]) => real.has(n) && !proxied.has(n)));
  const seedFile = join(ctx.work, ".output-seed");
  try { writeFileSync(seedFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  outputSeed = readFileSync(seedFile, "utf8");
  scrub = outputFilter(Object.values(keys), outputSeed);
}

/** Why a proxied service ran as it did, before any call. */
function proxyWhy(a: Access, use: AccessUse, mode: ProxyConfig["live"], repair: boolean): AccessUse {
  const budget = a.proxy?.budget ?? 0;
  // `recorded` on every proxied service: a run whose calls all replayed stays "recorded", not a fake.
  if (mode === "all" && repair) return { ...use, real: true, recorded: true, why: `${use.why}; first-attempt answers replay when available, other calls go to the real service (up to ${budget})` };
  if (mode === "all") return { ...use, real: true, recorded: true, why: `${use.why}; every call went to the real service (up to ${budget})` };
  if (mode === "miss") return { ...use, real: true, recorded: true, why: `recorded answers first; a call without one may go to the real service (up to ${budget})` };
  return { ...use, real: false, recorded: true, why: `recorded answers only: ${use.why}` };
}

const proxyFile = (ctx: RunContext, a: Access, ext: string) => join(ctx.work, `proxy-${a.name}.${ext}`);

function carryRecordings(ctx: RunContext, a: Access, cfg: ProxyConfig): string | undefined {
  if (!ctx.previousAttempt) return undefined;
  const dir = join(ctx.previousAttempt, "out", "recordings", a.name);
  try {
    const previous = JSON.parse(readFileSync(join(ctx.previousAttempt, "work", `proxy-${a.name}.config.json`), "utf8")) as ProxyConfig;
    // A repaired recipe may point the same variable at a different provider or change how it matches requests.
    if (previous.upstream === cfg.upstream && previous.auth === cfg.auth && previous.write === dir
      && JSON.stringify(previous.ignore) === JSON.stringify(cfg.ignore) && existsSync(dir)) return dir;
  } catch {
    // The first attempt may have stopped before starting this proxy.
  }
  return undefined;
}

async function proxyHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(new URL("/__gespann/health", url), { signal: AbortSignal.timeout(1000) });
    return response.ok && (await response.json() as { ok?: boolean }).ok === true;
  } catch {
    return false;
  }
}

/**
 * Starts gespann's recording proxy for each service that has one (`gespann verify proxy`), hands it
 * the key over stdin (never an argument, a file or the environment of a recipe command), and adds the
 * proxy's address to $GESPANN_ENV under the variable the app reads. Returns why one did not start.
 */
async function proxiesUp(ctx: RunContext, r: Recipe, state: State, watched: WatchedService[], keys: Record<string, string>, modes: Map<string, ProxyConfig["live"]>): Promise<string | undefined> {
  const bin = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "../bin.js", import.meta.url));
  for (const a of r.access) {
    if (!a.proxy) continue;
    const ready = localSpan(ctx.work, "Readiness", scrub(`Proxy ${a.name}`));
    const mode = modes.get(a.name) ?? "none";
    const cfg: ProxyConfig = {
      name: a.about,
      upstream: a.proxy.upstream,
      auth: a.proxy.auth,
      live: mode,
      budget: a.proxy.budget,
      ignore: a.proxy.ignore,
      read: [...(a.proxy.recordings ? [join(ctx.root, a.proxy.recordings)] : []), join(ctx.out, "recordings", a.name)],
      write: join(ctx.out, "recordings", a.name),
      misses: join(ctx.work, "misses", a.name),
      stats: proxyFile(ctx, a, "stats.json"),
      events: join(ctx.out, "proxy-events.jsonl"),
      progress: join(ctx.work, "progress.json"),
    };
    const carry = carryRecordings(ctx, a, cfg);
    if (carry) cfg.carry = carry;
    const config = proxyFile(ctx, a, "config.json");
    const urlFile = proxyFile(ctx, a, "url");
    writeFileSync(config, `${JSON.stringify(cfg, null, 2)}\n`);
    rmSync(urlFile, { force: true });
    const fd = openSync(proxyFile(ctx, a, "log"), "a", 0o600);
    // Not even a CI runner's own copy of a key lands in the proxy's environment: it comes over stdin.
    const quiet = { ...process.env, ...Object.fromEntries(r.access.map((x) => [x.name, undefined])) };
    const child = spawn(process.execPath, [bin, "verify", "proxy", "--config", "-", "--url-file", urlFile], { cwd: ctx.root, env: quiet, detached: true, stdio: ["pipe", fd, fd] });
    closeSync(fd);
    child.on("error", (error) => log(ctx, `✗ proxy ${a.name}: ${error.message}`));
    child.stdin?.on("error", () => { /* a proxy that exits early never publishes its URL */ });
    child.stdin?.end(JSON.stringify({ cfg, secret: mode === "none" ? "" : (keys[a.name] ?? "") }));
    child.unref();
    if (!child.pid) {
      ready(false);
      return `the recording proxy for ${a.about} could not start`;
    }
    const name = `proxy ${a.name}`;
    state.services.push({ name, pid: child.pid });
    watched.push({ name, child, proxyLog: proxyFile(ctx, a, "log") });
    save(ctx, state);
    let url = "";
    const until = performance.now() + 15_000;
    while (left(until) && !url && alive(child.pid as number)) {
      if (existsSync(urlFile)) url = readFileSync(urlFile, "utf8").trim();
      if (!url) await sleep(Math.min(100, left(until)));
    }
    const healthy = !!url && await proxyHealthy(url);
    ready(healthy);
    if (!healthy) return `the recording proxy for ${a.about} did not start (log: ${proxyFile(ctx, a, "log")})`;
    appendFileSync(envFile(ctx), `${a.proxy.url}=${url}\n`);
    log(ctx, `✓ recording proxy for ${a.about} at ${url} (${mode === "none" ? "recordings only" : mode === "all" && !carry ? "every call real" : "real on a miss"})`);
  }
  return undefined;
}

/** Adds what each proxy did to the run's access.json: answers replayed, real calls, misses. */
function proxyCounts(ctx: RunContext, r: Recipe): void {
  const uses = readAccess(ctx.work);
  let changed = false;
  const next = uses.map((u) => {
    const a = r.access.find((x) => x.name === u.name);
    if (!a?.proxy || !existsSync(proxyFile(ctx, a, "stats.json")) || / · \d+ replayed/.test(u.why)) return u;
    const s = readStats(proxyFile(ctx, a, "stats.json"));
    changed = true;
    const parts = [`${s.replayed} replayed`, `${s.live} real`, `${s.missed} without an answer${s.overBudget ? ` (${s.overBudget} over budget)` : ""}`];
    return { ...u, real: s.live > 0, why: `${u.why} · ${parts.join(", ")}` };
  });
  if (changed) writeFileSync(join(ctx.work, ACCESS_FILE), `${JSON.stringify(next, null, 2)}\n`);
}

/** The services as the run ran them, from $GESPANN_WORK/access.json; empty before prepare or without any. */
export function readAccess(work: string): AccessUse[] {
  try {
    const list = JSON.parse(readFileSync(join(work, ACCESS_FILE), "utf8")) as unknown;
    return Array.isArray(list) ? (list as AccessUse[]) : [];
  } catch {
    return [];
  }
}

/** `KEY=value` lines the steps appended to $GESPANN_ENV; later lines win. */
export function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1] as string] = m[2] as string;
  }
  return out;
}

export function expand(text: string, env: Record<string, string | undefined>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a: string | undefined, b: string | undefined) => env[(a ?? b) as string] ?? "");
}

function env(ctx: RunContext): NodeJS.ProcessEnv {
  // A service without a key handed out sees no variable, whatever the machine's environment holds: it runs the fake.
  // A service behind gespann's proxy gets a placeholder: its SDK starts, and the proxy holds the key.
  return {
    ...process.env,
    GESPANN_PR: ctx.pr,
    GESPANN_HEAD: ctx.head,
    GESPANN_BASE: ctx.base,
    GESPANN_RUN: ctx.run,
    GESPANN_WORK: ctx.work,
    GESPANN_OUT: ctx.out,
    GESPANN_ENV: envFile(ctx),
    GESPANN_PROJECT: dirname(resolve(ctx.recipeFile)),
    ...readEnvFile(envFile(ctx)),
    // Last: a step's $GESPANN_ENV line cannot hand out a key gespann withheld, or replace the stored one.
    ...serviceVariables,
    ...keyEnv,
  };
}

/** The most of a command's stdout and of its stderr that is kept (its end): a runaway step must not take the memory. */
export const MAX_OUTPUT = 64 * 1024 * 1024;

/** The end of a stream, kept as it arrives: at most `max` bytes plus the chunk that came last, never the whole stream. */
class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.chunks.length > 1 && this.size - (this.chunks[0] as Buffer).length >= this.max) this.size -= (this.chunks.shift() as Buffer).length;
  }
  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - this.max)).toString("utf8");
  }
}

/** What `runCaptured` returns, as `spawnSync` would. */
export type Captured = Pick<SpawnSyncReturns<string>, "status" | "signal" | "error" | "stdout" | "stderr">;

/** After the command exits, how long its pipes may stay quiet before what it wrote counts as read, and how long they are read at most. */
const QUIET_MS = 100;
const DRAIN_MS = 2000;
/** After the timeout's SIGTERM, how long a command may take to end before SIGKILL ends it: one that ignores SIGTERM never hangs `prepare`. */
export const KILL_GRACE_MS = 2000;

/**
 * Runs a command with its stdout and stderr read through pipes, keeping the last `max` bytes (`MAX_OUTPUT`) of
 * each in memory as they arrive: a runaway step neither fills the disk nor the memory. It returns once the
 * command itself has exited and what it wrote is read, not when every process holding its pipes closed them:
 * a recipe command that leaves a daemon behind (`server &`, `sleep 20 &`) must not keep `prepare` waiting
 * until the recipe's timeout. Such a daemon keeps writing into the pipes after that: they go to a detached
 * `cat` into /dev/null, so it never dies of a closed pipe, and nothing it writes is kept anywhere.
 */
const left = (deadline: number) => Math.max(0, deadline - performance.now());
const timeoutError = (file: string) => Object.assign(new Error(`${file} ETIMEDOUT`), { code: "ETIMEDOUT" });
const timedOut = (r: Captured) => (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";

export function runCaptured(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; max?: number; killGrace?: number; onSpawn?: (pid: number) => void }): Promise<Captured> {
  const max = opts.max ?? MAX_OUTPUT;
  const deadline = performance.now() + opts.timeout;
  if (!left(deadline)) return Promise.resolve({ status: null, signal: null, error: timeoutError(file), stdout: "", stderr: "" });
  return new Promise((resolveRun) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const [out, err] = [new Tail(max), new Tail(max)];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    const pid = child.pid;
    let error: Error | undefined;
    let done = false;
    let quiet: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    let abandon: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      error = timeoutError(file);
      if (pid) signalGroup(pid, "SIGTERM");
      kill = setTimeout(() => {
        if (pid) signalGroup(pid, "SIGKILL");
        abandon = setTimeout(() => end(null, null), 1000);
      }, opts.killGrace ?? KILL_GRACE_MS);
    }, Math.min(2_147_483_647, Math.ceil(left(deadline))));
    const end = (status: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(kill);
      clearTimeout(abandon);
      clearTimeout(quiet);
      clearTimeout(drain);
      if (error) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      } else {
        handOff(child.stdout, child.stderr);
      }
      resolveRun({ status, signal, error, stdout: out.text(), stderr: err.text() });
    };
    child.on("error", (e) => {
      error = e;
      if (pid === undefined) end(null, null);
    });
    child.on("exit", (status, signal) => {
      clearTimeout(timer);
      if (!left(deadline)) error = timeoutError(file);
      if (error && pid) signalGroup(pid, "SIGKILL");
      // Every process that held the pipes closed them: everything is read.
      child.on("close", () => end(status, signal));
      // A daemon holds them: wait for quiet, without charging pipe drain to the command's exit time.
      const wait = () => {
        clearTimeout(quiet);
        quiet = setTimeout(() => end(status, signal), QUIET_MS);
      };
      child.stdout.on("data", wait);
      child.stderr.on("data", wait);
      wait();
      drain = setTimeout(() => end(status, signal), DRAIN_MS);
    });
    if (pid) opts.onSpawn?.(pid);
  });
}

/**
 * Gives each pipe a daemon still holds to its own detached `cat` into /dev/null, which ends when the last writer
 * closes it. The pipe must be the `cat`'s stdin: Node's pipe is a non-blocking socket, and libuv makes it blocking
 * in the child only for fds 0-2. Handed over as fd 3, `cat` on Linux reads EAGAIN at once and exits, and the
 * daemon dies of SIGPIPE on its next write.
 */
function handOff(...pipes: Readable[]): void {
  for (const p of pipes) {
    if (p.readableEnded || p.destroyed) continue;
    try {
      spawn("cat", [], { detached: true, stdio: [p, "ignore", "ignore"] }).unref();
    } catch {
      // No sink: a daemon that writes again ends on the closed pipe, as it would have before.
    }
  }
  for (const p of pipes) p.destroy();
}

/** Journal the foreground group as well, so finish can stop it after an interrupted prepare. */
async function captureSetup(ctx: RunContext, state: State | undefined, name: string, args: string[], vars: NodeJS.ProcessEnv, timeout: number, max?: number): Promise<Captured> {
  const result = await runCaptured("bash", args, {
    cwd: ctx.root, env: vars, timeout, ...(max ? { max } : {}),
    onSpawn: (pid) => {
      if (!state) return;
      state.active = { name, pid };
      save(ctx, state);
    },
  });
  if (state?.active) {
    if (timedOut(result) && groupsStillRunning([state.active]).length) state.services.push(state.active);
    delete state.active;
    save(ctx, state);
  }
  return result;
}

async function runStep(ctx: RunContext, step: Step, timeoutMs: number, state?: State, vars = env(ctx), phase = "Prepare step"): Promise<{ ok: boolean; timedOut: boolean; stdout: string; status: string }> {
  const end = localSpan(ctx.work, phase, scrub(step.name));
  log(ctx, `▶ ${step.name}`);
  const r = await captureSetup(ctx, state, step.name, ["-c", step.run], vars, timeoutMs);
  if (r.stdout) appendFileSync(logFile(ctx), scrub(r.stdout));
  if (r.stderr) appendFileSync(logFile(ctx), scrub(r.stderr));
  const expired = timedOut(r);
  const ok = !r.error && r.status === 0;
  const cache = /^gespann-cache: (hit|miss)$/m.exec(r.stdout)?.[1];
  end(ok, cache === "hit" || cache === "miss" ? cache : undefined);
  const status = expired ? "timed out" : `exit ${r.status ?? r.signal ?? r.error?.message}`;
  log(ctx, `${ok ? "✓" : "✗"} ${step.name}${ok ? "" : ` (${status})`}`);
  return { ok, timedOut: expired, stdout: scrub(r.stdout), status };
}

/** A background command's log stays under `bytes`: its first `headBytes` and its newest output. */
export const serviceLog = { bytes: 16 * 1024 * 1024, headBytes: 256 * 1024 };

// Reads the command's output and appends it to the log. Once the log passes its limit, the middle
// goes: the head stays for context, then a line says how much was dropped, then the newest output,
// where a crash leaves its error. Never exits early, so a noisy service keeps running. Teardown signals it only
// after the end of the output (stopGroups); a SIGTERM to the whole group does not end it either.
const LOG_DRAIN = `const fs = require("fs");
process.on("SIGTERM", () => {});
const [file, cap, head] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])];
const keep = Math.max(4096, Math.floor((cap - head) / 2));
const fd = fs.openSync(file, "a+");
let size = fs.fstatSync(fd).size, dropped = 0, marker = 0;
process.stdin.on("data", (chunk) => {
  try {
    fs.writeSync(fd, chunk);
    size += chunk.length;
    if (size <= cap) return;
    const start = Math.max(head + marker, size - keep);
    const tail = Buffer.alloc(size - start);
    fs.readSync(fd, tail, 0, tail.length, start);
    const newline = tail.indexOf(10);
    const cut = newline >= 0 && newline < 4096 ? newline + 1 : 0;
    dropped += start + cut - head - marker;
    const note = Buffer.from("\\n[gespann: " + dropped + " bytes of this log were dropped here to keep it under " + Math.round(cap / 1048576) + " MiB; the newest output follows]\\n");
    fs.ftruncateSync(fd, head);
    fs.writeSync(fd, note);
    fs.writeSync(fd, tail.subarray(cut));
    marker = note.length;
    size = head + marker + tail.length - cut;
  } catch {}
});
process.stdin.on("error", () => {});`;

const OUTPUT_FILTER = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./output-pipe.ts" : "./output-pipe.js", import.meta.url));

/** The name the log readers run under, and the launcher until it becomes the service: teardown leaves them be until the end of the output. */
const LOG_READER = "gespann-log";

/** The group leader becomes the service itself. Its log reader can outlive it when a descendant
 * inherits the output. Only the reader inherits the original stdout, which closes after drain.
 * The reader first filters the credentials named in `names` (output-pipe), then keeps the log bounded;
 * the service itself runs without the filter's seed. */
export function loggedCommand(command: string, file: string, names: string[] = []): string[] {
  const bounded = `exec env -u GESPANN_OUTPUT_SEED bash -c "$1" > >(exec -a ${LOG_READER} "$2" "$7" "$4" "\${@:8}" | exec -a ${LOG_READER} "$2" -e "$3" "$4" "$5" "$6") 2>&1`;
  const limits = [String(serviceLog.bytes), String(Math.min(serviceLog.headBytes, serviceLog.bytes))];
  return ["-c", bounded, "gespann-log", command, process.execPath, LOG_DRAIN, file, ...limits, OUTPUT_FILTER, ...names];
}

/** Starts a long-running command in its own process group so teardown can stop all of it. */
function background(ctx: RunContext, name: string, command: string): ChildProcess {
  const up = localSpan(ctx.work, "Prepare step", scrub(name));
  const file = join(ctx.work, `${stepFileName(name)}.log`);
  const fd = openSync(file, "a");
  const child = spawn("bash", loggedCommand(command, file, Object.keys(keyEnv)), { cwd: ctx.root, env: { ...env(ctx), GESPANN_OUTPUT_SEED: outputSeed }, detached: true, stdio: ["ignore", "pipe", fd], argv0: LOG_READER });
  closeSync(fd);
  // A healthy service and its logger stay up after the prepare CLI exits.
  child.stdout?.resume();
  if (child.stdout instanceof Socket) child.stdout.unref();
  child.on("error", (error) => log(ctx, `✗ ${name}: ${error.message}`));
  child.unref();
  up(!!child.pid);
  log(ctx, `▶ ${name} in the background (pid ${child.pid}, log ${file})`);
  return child;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

function writeJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, file);
}

function save(ctx: RunContext, s: State): void {
  writeJson(stateFile(ctx), s);
}

function readRunJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function load(ctx: RunContext): State | undefined {
  const s = readRunJson<State>(stateFile(ctx));
  const group = (g: ProcessGroup) => typeof g?.name === "string" && Number.isSafeInteger(g.pid) && g.pid > 1;
  if (!Array.isArray(s?.services) || !s.services.every(group)) return undefined;
  if (!Array.isArray(s.alongside) || !s.alongside.every((a) =>
    group(a) && typeof a.statusFile === "string" && dirname(a.statusFile) === ctx.work && typeof a.required === "boolean")) return undefined;
  if (s.active !== undefined && !group(s.active)) return undefined;
  if ([s.upDone, s.tornDown].some((v) => v !== undefined && typeof v !== "boolean")) return undefined;
  return s;
}

/** A run can have reached env.up even if its process list is unreadable. */
function environmentMayBeUp(ctx: RunContext): boolean {
  const state = readRunJson<Pick<State, "upDone" | "url">>(stateFile(ctx));
  if (typeof state?.upDone === "boolean") return state.upDone;
  if (typeof state?.url === "string" && isCopyUrl(state.url)) return true;
  return readRunJson<Prepared>(preparedFile(ctx))?.ok === true;
}

function groupsStillRunning(groups: ProcessGroup[]): ProcessGroup[] {
  const present = groups.filter(({ pid }) => signalGroup(pid, 0));
  if (!present.length) return present;
  // In a sandbox whose PID 1 does not reap, a zombie still answers kill(0) but cannot serve or write.
  const ps = spawnSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8", timeout: 200 });
  if (ps.status !== 0) return present;
  const running = new Set(ps.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+([^Z\s])/.exec(line);
    return m ? [Number(m[1])] : [];
  }));
  return present.filter(({ pid }) => running.has(pid));
}

/**
 * The services among `groups` that still run, for the flag-switch notes. A piped group's log readers outlive its
 * command by a moment, so its leader (the command itself) decides; teardown still stops the whole group.
 * When `ps` cannot answer (timed out, missing, or a `ps` without `-p`), the leader still decides, by `running`: a
 * leader that exited while `ps` blocked this thread is a zombie nobody reaped yet, and answers a signal 0.
 */
function servicesStillRunning(groups: ProcessGroup[]): ProcessGroup[] {
  const piped = groups.filter((g) => g.piped);
  const ps = piped.length ? spawnSync("ps", ["-o", "pid=,stat=", "-p", piped.map((g) => g.pid).join(",")], { encoding: "utf8", timeout: 200 }) : undefined;
  // procps exits 1 when none of the processes exists, which the signal 0 says just as well.
  const leaders = ps?.status === 0 ? new Set(ps.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+([^Z\s])/.exec(line);
    return m ? [Number(m[1])] : [];
  })) : undefined;
  const plain = new Set(groupsStillRunning(groups.filter((g) => !g.piped)));
  return groups.filter((g) => (g.piped ? (leaders ? leaders.has(g.pid) : running(g.pid)) : plain.has(g)));
}

/** A process that still runs: it answers signal 0 and, where /proc says so without a spawn, is no zombie. */
function running(pid: number): boolean {
  if (!alive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch {
    return true;
  }
}

/** Of one group, its processes that still run (`all`) and of those the service's (`service`): all but the log readers. */
interface Members { all: number[]; service: number[] }

/**
 * One process listing for `groups`: a group without a running process is missing. The leader always counts as the
 * service's (also before it becomes the service). Undefined when `ps` cannot say: missing, failed (BusyBox without
 * `-o`), slower than 200 ms, or not one row it prints can be read.
 */
function listMembers(groups: ProcessGroup[]): Map<number, Members> | undefined {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat=,args="], { encoding: "utf8", timeout: 200 });
  if (ps.status !== 0) return undefined;
  const wanted = new Set(groups.map(({ pid }) => pid));
  const found = new Map<number, Members>();
  let rows = 0;
  for (const line of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    rows++;
    const [pid, pgid, args] = [Number(m[1]), Number(m[2]), m[4] ?? ""];
    if (m[3]?.startsWith("Z") || !wanted.has(pgid)) continue;
    const members = found.get(pgid) ?? { all: [], service: [] };
    found.set(pgid, members);
    members.all.push(pid);
    if (pid === pgid || (args !== LOG_READER && !args.startsWith(`${LOG_READER} `))) members.service.push(pid);
  }
  return rows ? found : undefined;
}

/**
 * Stops the groups, at most KILL_GRACE_MS + DRAIN_MS + 2 s plus a few listings. A service gets SIGTERM, after
 * KILL_GRACE_MS SIGKILL; a piped group's log readers get no signal until they had DRAIN_MS to read the service's last
 * words to the end of its output, then SIGKILL ends whatever is left of every group. One `ps` listing says which
 * processes are the service's; when `ps` cannot say, only the leader gets the service's signals, by process id, and
 * its children end with the group. The waits watch those processes by signal 0 and list again only when something
 * is still up at a deadline, or when only processes the listing did not know keep a group open.
 */
async function stopGroups(groups: ProcessGroup[]): Promise<ProcessGroup[]> {
  const present = groups.filter(({ pid }) => signalGroup(pid, 0));
  let listed = present.length ? listMembers(present) : new Map<number, Members>();
  let pending = present.filter(({ pid }) => !listed || listed.has(pid));
  const known = (pgid: number) => listed?.get(pgid)?.all.some(running) ?? false;
  // A plain group is signalled whole; a piped group's service by process id, so its log readers keep reading.
  const targets = (g: ProcessGroup) => (!g.piped ? [-g.pid] : listed ? listed.get(g.pid)?.service ?? [] : [g.pid]);
  const up = (target: number) => (target > 0 ? running(target) : signalGroup(-target, 0) && (!listed || known(-target)));
  for (const [signal, wait] of [["SIGTERM", KILL_GRACE_MS], ["SIGKILL", 1000]] as const) {
    const sent = pending.flatMap(targets);
    for (const target of sent) {
      try {
        process.kill(target, signal);
      } catch {
        // already gone
      }
    }
    const until = performance.now() + wait;
    while (sent.some(up) && left(until)) await sleep(Math.min(25, left(until)));
    if (!sent.some(up)) break;
    // Still up at the deadline: list again, so SIGKILL also reaches a child the service started meanwhile.
    if (listed) listed = listMembers(pending);
  }
  // The services are gone: their log readers reach the end of the output and end by themselves.
  const until = performance.now() + DRAIN_MS;
  let relist = 0;
  for (;;) {
    pending = pending.filter(({ pid }) => signalGroup(pid, 0));
    if (listed && pending.length && !pending.some(({ pid }) => known(pid)) && performance.now() >= relist) {
      // Only processes the listing did not know (or zombies) still answer: ask `ps` at most every 250 ms.
      pending = groupsStillRunning(pending);
      relist = performance.now() + 250;
    }
    if (!pending.length || !left(until)) break;
    await sleep(Math.min(25, left(until)));
  }
  for (const { pid } of pending) signalGroup(pid, "SIGKILL");
  const end = performance.now() + 1000;
  while (pending.length && left(end)) {
    await sleep(Math.min(50, left(end)));
    pending = groupsStillRunning(pending);
  }
  return pending;
}

/**
 * Starts the mirror (`gespann mirror`) in the background like a service, so teardown stops it, and
 * waits for its URL. Undefined when it does not start: the tester then goes through the sizes one by one.
 */
async function mirrorUp(ctx: RunContext, state: State, url: string, viewports: Viewport[]): Promise<string | undefined> {
  const out = join(ctx.work, "mirror.json");
  const bin = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "../bin.js", import.meta.url));
  const command = [process.execPath, bin, "mirror", "--url", url, "--sizes", viewports.map((v) => v.id).join(","), "--notes", join(ctx.work, "mirror-notes.txt"), "--layout", join(ctx.work, MIRROR_LAYOUT), "--out", out];
  const { pid } = background(ctx, "mirror", `exec ${command.map(shellQuote).join(" ")}`);
  if (!pid) return undefined;
  state.services.push({ name: "mirror", pid, piped: true });
  save(ctx, state);
  const until = performance.now() + 15_000;
  for (; left(until) && alive(pid); await sleep(Math.min(200, left(until)))) {
    if (!existsSync(out)) continue;
    try {
      const m = JSON.parse(readFileSync(out, "utf8")) as { url?: string };
      if (m.url) {
        log(ctx, `✓ mirror for ${viewports.length} screen sizes at ${m.url}`);
        return m.url;
      }
    } catch {
      // still being written
    }
  }
  log(ctx, "✗ the mirror did not start; the tester checks the screen sizes one after the other");
  return undefined;
}

const kitService = (kit: string) => `kit ${kit}`;

function kitSheet(uses: KitUse[], vars: NodeJS.ProcessEnv): string {
  return `${uses.map((u) => `- ${u.kit} (${u.about}): ${expand(u.note, vars)}`).join("\n")}\n`;
}

/**
 * Starts one background service and waits for its `ready` check. Returns why it did not come up, or
 * nothing. A check that never passed leaves its last output in the log.
 */
async function startService(ctx: RunContext, state: State, watched: WatchedService[], s: Service): Promise<string | undefined> {
  const child = background(ctx, s.name, s.run);
  const { pid } = child;
  if (!pid) return `service "${s.name}" could not start`;
  state.services.push({ name: s.name, pid, piped: true });
  watched.push({ name: s.name, child });
  save(ctx, state);
  if (!s.ready) return undefined;
  const ready = localSpan(ctx.work, "Readiness", scrub(s.name));
  const until = performance.now() + s.readyTimeout * 1000;
  let last = "";
  let interval = 50;
  const canServe = () => child.exitCode === 0 || alive(pid);
  while (left(until) && canServe()) {
    const check = await captureSetup(ctx, state, `${s.name} readiness check`, ["-c", s.ready], env(ctx), Math.max(100, Math.min(30_000, left(until))), 4096);
    if (!check.error && check.status === 0 && canServe()) {
      ready(true);
      log(ctx, `✓ ${s.name} ready`);
      return undefined;
    }
    last = `${check.stdout}${check.stderr}`.trim();
    if (!canServe()) break;
    await sleep(Math.min(interval, left(until)));
    interval = Math.min(1000, interval * 2);
  }
  ready(false);
  if (last) appendFileSync(logFile(ctx), `${scrub(last)}\n`);
  if (canServe()) return `service "${s.name}" was not ready within ${s.readyTimeout} s`;
  // Its last words ("pull access denied") must be in the log before the failure is reported and teardown runs.
  await logged(child);
  return `service "${s.name}" stopped before it was ready (log ${join(ctx.work, `${stepFileName(s.name)}.log`)})`;
}

/**
 * Waits until a stopped service's log readers have written all its output: they hold the service's original
 * stdout until their end of file. At most DRAIN_MS, so a descendant that keeps the pipe open holds up nothing.
 */
async function logged(child: ChildProcess): Promise<void> {
  const drain = child.stdout;
  if (!drain || drain.readableEnded || drain.destroyed) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      drain.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, DRAIN_MS);
    drain.once("close", done);
  });
}

async function serviceFailure(ctx: RunContext, r: Recipe, watched: WatchedService[]): Promise<PrepareFailure | undefined> {
  const stopped = watched.find(({ child, proxyLog }) => {
    if (child.signalCode !== null) return true;
    if (child.exitCode !== null) return child.exitCode !== 0 || proxyLog !== undefined;
    return proxyLog !== undefined && child.pid !== undefined && !alive(child.pid);
  });
  if (!stopped) return undefined;
  const { name, child, proxyLog } = stopped;
  // The exit is already authoritative. Give the drain time to write the last buffered bytes,
  // but never wait for a descendant that kept the pipe open.
  if (!proxyLog) await logged(child);
  const declared = r.env.readiness?.find((check) => check.name === name);
  const address = declared?.url ? expand(declared.url, env(ctx)) : "";
  const url = httpUrl(address) ?? tcpUrl(address);
  const log = proxyLog ?? join(ctx.work, `${stepFileName(name)}.log`);
  let logTail = "";
  try {
    const fd = openSync(log, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      const size = info.isFile() ? info.size : 0;
      const buffer = Buffer.alloc(Math.min(size, 4096));
      const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
      const lines = buffer.toString("utf8", 0, read).trimEnd().split("\n");
      // The first line may have been read only in part. A sole line stays: its end is the error.
      if (size > buffer.length && lines.length > 1) lines.shift();
      logTail = scrub(lines.slice(-8).join("\n")).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(-800);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The stopped process may have written no log.
  }
  const status = child.signalCode ?? (child.exitCode === null ? "" : `exit ${child.exitCode}`);
  const reason = `background service exited before testing${status ? ` (${status})` : ""}`;
  return { stage: "readiness", name, ...(url ? { url: probeUrl(url) } : {}), code: "service-exited", reason, ...(logTail ? { logTail } : {}) };
}

async function checkReadiness(ctx: RunContext, r: Recipe, watched: WatchedService[], url: string, validateCopy: boolean): Promise<PrepareFailure | undefined> {
  const vars = env(ctx);
  const origins = new Set<string>();
  const targets: { name: string; url: URL; mode: ProbeMode }[] = [];
  // Setup and repair still check the browser entry unless the recipe validates its own flow.
  const defaultValidation = validateCopy && !r.env.validate;
  const checkEntry = r.env.entryProbe === undefined || defaultValidation;
  const simulator = checkEntry && simulatorBundle(url);
  const entry = httpUrl(url);
  if (entry) origins.add(entry.origin);
  if (checkEntry && !simulator) {
    const target = entry ?? tcpUrl(url);
    if (!target) return { stage: "readiness", name: "env.url", code: "invalid-url", reason: "expected an HTTP(S), WebSocket or tcp://host:port URL without credentials" };
    targets.push({ name: "env.url", url: target, mode: defaultValidation ? "setup" : "entry" });
  }
  const healthChecks = [
    { name: "env.url", url: r.env.entryProbe ?? false },
    ...(r.env.readiness ?? []),
  ];
  for (const check of healthChecks) {
    if (check.url === false) continue;
    const value = expand(check.url, vars);
    const http = httpUrl(value);
    const target = http ?? tcpUrl(value);
    if (!target) return { stage: "readiness", name: check.name, code: "invalid-url", reason: "expected an HTTP(S), WebSocket or tcp://host:port URL without credentials" };
    if (http) origins.add(http.origin);
    targets.push({ name: check.name, url: target, mode: "health" });
  }
  for (const origin of r.env.origins ?? []) {
    const allowed = httpUrl(expand(origin, vars));
    if (!allowed || allowed.pathname !== "/" || allowed.search || allowed.hash) {
      return { stage: "readiness", name: "env.origins", code: "invalid-url", reason: "expected HTTP(S) origins without paths or credentials" };
    }
    origins.add(allowed.origin);
  }
  const stopped = await serviceFailure(ctx, r, watched);
  if (stopped) return stopped;
  const until = performance.now() + READINESS_MS;
  const checks: Promise<PrepareFailure | undefined>[] = targets.map(async (target): Promise<PrepareFailure | undefined> => {
    const failure = await probe(target.url, origins, until, target.mode);
    return failure && { stage: "readiness", name: target.name, ...failure };
  });
  if (simulator) {
    const bundle = simulator;
    checks.push((async () => {
      const proc = await runCaptured("xcrun", ["simctl", "spawn", "booted", "launchctl", "list"], { cwd: ctx.root, env: process.env, timeout: left(until) });
      const running = proc.stdout.split("\n").some((line) => /^\s*\d+\s/.test(line) && line.includes(`UIKitApplication:${bundle}[`));
      if (running && !proc.error && proc.status === 0) return undefined;
      const reason = timedOut(proc)
        ? "simulator readiness check timed out"
        : proc.error || proc.status !== 0
          ? "could not inspect the booted iOS Simulator"
          : "app is not running in the booted iOS Simulator";
      return { stage: "readiness", name: "env.url", url, code: "simulator", reason };
    })());
  }
  const results = await Promise.all(checks);
  return await serviceFailure(ctx, r, watched) ?? results.find((failure) => failure !== undefined);
}

function prepareMessage(failure: PrepareFailure): string {
  if (failure.stage === "setup") return failure.reason;
  return `readiness check "${failure.name}"${failure.url ? ` at ${failure.url}` : ""}: ${failure.reason}${failure.logTail ? `\n${failure.logTail}` : ""}`;
}

/**
 * Brings the copy up. `fork`: the PR comes from a fork, so no recipe command gets a key, whether from
 * `keysFile` (still deleted at once) or from the environment.
 */
export async function prepare(ctx: RunContext, r: Recipe, viewports: Viewport[] = [], keysFile?: string, fork = false, data?: string, validateCopy = false): Promise<Prepared> {
  mkdirSync(ctx.work, { recursive: true });
  mkdirSync(ctx.out, { recursive: true });
  const names = r.access.map((a) => a.name);
  const { keys: stored, policy, legacy } = readRunKeys(keysFile, names);
  const proposed = r.access;
  if (policy) r = { ...r, access: policy.access };
  const keys = fork ? {} : stored;
  for (const file of [preparedFile(ctx), join(ctx.work, "result.json"), join(ctx.out, "verdict.json")]) rmSync(file, { force: true });
  if (existsSync(stateFile(ctx))) {
    useAccess(ctx, r, {}, proposed);
    const errors = await teardown(ctx, r);
    if (errors.length) return { ok: false, error: `could not reuse the run directory: ${errors.join("; ")}. Use a fresh run directory after checking the previous copy.` };
    // Only a reused directory is emptied. The orchestrator stages inputs and carried proof before
    // the first prepare (PR text, linked issues, reference images, settled checks and first-* proof).
    for (const dir of [ctx.work, ctx.out]) {
      for (const file of readdirSync(dir)) rmSync(join(dir, file), { recursive: true, force: true });
    }
  } else {
    // An older or interrupted run can leave these without a state file.
    for (const file of readdirSync(ctx.work)) {
      if (file === "env" || file === DATA_FILE || file === PDD_FILE || file.endsWith(".exit") || file.endsWith(".exit.tmp")) rmSync(join(ctx.work, file), { force: true });
    }
  }
  const state: State = { services: [], alongside: [] };
  const watched: WatchedService[] = [];
  save(ctx, state);
  // `gespann verify flag` runs recipe commands for this run later, from the work dir alone.
  writeJson(join(ctx.work, "context.json"), ctx);
  // The run log says which access list applied: under the approved policy always, also when it grants
  // nothing; with keys sent the old way (an older part of gespann), that the policy is not in force.
  const accessNotice = [
    policy && !fork ? `Key policy in force: ${policy.source ?? "the approved access list"}.` : undefined,
    policy?.notice ?? (policy && !isDeepStrictEqual(proposed, policy.access) ? `The access list in this run's recipe is not the approved one and does not apply. ${policy.instruction}` : undefined),
    legacy && !fork ? "The approved key policy is not in force for this run: an older part of gespann handed the keys out without it, so this run's own recipe decides which stored keys it uses and where they go. Upgrade every part of gespann to the same release (docs/self-host.md#upgrading)." : undefined,
  ].filter(Boolean).join(" ") || undefined;
  if (policy) writeJson(join(ctx.work, "approved-access.json"), policy.access);
  if (accessNotice) log(ctx, accessNotice);
  const plain = policy && !fork
    ? policy.uses.map((u) => u.real && !keys[u.name] ? { ...u, real: false, why: "no key available" } : u)
    : accessUses(r.access, keys, r.access.length && Object.keys(keys).length ? changedFiles(ctx.root, ctx.base, ctx.head) : [], fork);
  const modes = new Map(r.access.map((a, i) => [a.name, proxyMode(a, plain[i] as AccessUse, keys, fork)]));
  const uses = plain.map((u, i) => (r.access[i]?.proxy ? proxyWhy(r.access[i] as Access, u, modes.get(u.name) ?? "none", !!ctx.previousAttempt) : u));
  for (const denied of policy?.withheld ?? []) {
    const i = uses.findIndex((u) => u.name === denied.name);
    if (i < 0) uses.push(denied);
    else uses[i] = denied;
  }
  uses.push(...r.uses.filter((u) => u.kind === "fake").map((u): AccessUse => ({ name: u.kit, about: u.about, real: false, block: true, why: "a building block of gespann stands in for it" })));
  writeFileSync(join(ctx.work, ACCESS_FILE), `${JSON.stringify(uses, null, 2)}\n`);
  for (const u of uses) log(ctx, `${u.real ? "real" : "fake"} ${u.about} (${u.name}): ${u.why}`);
  useAccess(ctx, r, keys, proposed);
  const deadline = performance.now() + r.timeout * 60_000;
  // Each foreground command gets the remaining time or one second, whichever is greater.
  // Readiness has its own limits. The recipe's finite list of stages bounds the total wait.
  const stepTime = () => Math.max(1000, left(deadline));
  const fail = async (error: string, prepareFailure?: PrepareFailure): Promise<Prepared> => {
    if (prepareFailure) {
      state.prepareFailure = prepareFailure;
      save(ctx, state);
    }
    log(ctx, `✗ ${error}`);
    const errors = await teardown(ctx, r);
    for (const note of errors) log(ctx, `✗ ${note}`);
    const prepared: Prepared = { ok: false, error, ...(accessNotice ? { accessNotice } : {}), ...(prepareFailure ? { prepareFailure } : {}) };
    writeJson(preparedFile(ctx), prepared);
    return prepared;
  };
  const failPreparation = (issue: PrepareFailure) => {
    const failure = { ...issue, name: scrub(issue.name), reason: scrub(issue.reason), ...(issue.url ? { url: scrub(issue.url) } : {}) };
    return fail(prepareMessage(failure), failure);
  };
  // Keep command output in the sandbox's filtered run.log. The public failure identifies
  // the step, while repair can read its diagnostics before the worker removes the log.
  const failStep = (name: string, reason: string) => failPreparation({ stage: "setup", name, code: "step-failed", reason });
  const stepError = async (step: Step, label: string): Promise<string | undefined> => {
    const result = await runStep(ctx, step, stepTime(), state);
    return result.ok ? undefined : `${label} ${result.timedOut ? "timed out" : "failed"}`;
  };

  const proxyError = await proxiesUp(ctx, r, state, watched, keys, modes);
  if (proxyError) return failStep("recording proxy", proxyError);

  for (const u of r.uses) {
    const error = await startService(ctx, state, watched, { name: kitService(u.kit), run: u.run, ready: u.ready, readyTimeout: u.readyTimeout });
    if (error) return failStep(kitService(u.kit), error.replace(/^service/, "building block"));
    if (u.once) {
      const seed = await stepError({ name: `${kitService(u.kit)} seed`, run: u.once }, `the seed of building block "${u.kit}"`);
      if (seed) return failStep(`${kitService(u.kit)} seed`, seed);
    }
  }
  if (r.uses.length) writeFileSync(join(ctx.work, KITS_FILE), kitSheet(r.uses, env(ctx)));

  for (const s of r.setup) {
    const error = await stepError(s, `setup step "${s.name}"`);
    if (error) return failStep(s.name, error);
  }

  for (const s of r.services) {
    const error = await startService(ctx, state, watched, s);
    if (error) {
      const stopped = await serviceFailure(ctx, r, watched);
      return stopped ? failPreparation(stopped) : failStep(s.name, error);
    }
  }

  if (r.flags) {
    const f = await runStep(ctx, { name: "feature flags", run: r.flags.run }, stepTime(), state);
    if (!f.ok) return failStep("feature flags", `the feature-flag step ${f.timedOut ? "timed out" : "failed"}`);
    writeFileSync(join(ctx.work, "flags.md"), scrub(f.stdout));
  }

  state.upDone = true;
  // A copy can bind its port and time out before env.up returns.
  if (!r.env.url.includes("$") && isCopyUrl(r.env.url)) state.url = r.env.url;
  save(ctx, state);
  const upError = await stepError({ name: "environment up", run: r.env.up }, "env.up");
  if (upError) return failStep("env.up", upError);
  for (const a of r.access) {
    if (!a.proxy?.ready) continue;
    const probe = await runStep(ctx, { name: `${a.about} consumer proxy check`, run: a.proxy.ready }, Math.min(stepTime(), 30_000), state);
    if (!probe.ok) return failStep(`access.${a.name}.proxy.ready`, `the consumer of ${a.about} could not reach its recording proxy. Check access.${a.name}.proxy.ready and the service's network (log: ${logFile(ctx)})`);
  }
  const url = expand(r.env.url, env(ctx));
  state.url = url;
  if (!isCopyUrl(url)) return failPreparation({ stage: "readiness", name: "env.url", code: "invalid-url", reason: "expected a valid copy URL after env.up" });
  save(ctx, state);
  if (data) {
    const loaded = await loadData(ctx, r, state, data, stepTime());
    if (loaded) return fail(loaded);
  }

  const readyAt = performance.now();
  const unready = await checkReadiness(ctx, r, watched, url, validateCopy);
  if (unready) return failPreparation(unready);
  log(ctx, `✓ copy readiness verified in ${Math.round(performance.now() - readyAt)} ms`);

  if (validateCopy && r.env.validate) {
    const check = r.env.validate;
    const result = await runStep(ctx, check, stepTime(), state, { ...env(ctx), GESPANN_URL: url });
    if (!result.ok) {
      const target = httpUrl(url) ?? tcpUrl(url);
      return failPreparation({ stage: "readiness", name: check.name, url: target ? probeUrl(target) : url, code: "validation", reason: `setup validation command ${result.status}; see the prepare log` });
    }
  }

  for (const [index, a] of r.alongside.entries()) {
    const statusFile = join(ctx.work, `alongside-${index + 1}.exit`);
    const temp = shellQuote(`${statusFile}.tmp`);
    const { pid } = background(ctx, a.name, `(${a.run}); echo $? > ${temp} && mv -f -- ${temp} ${shellQuote(statusFile)}`);
    if (!pid) return fail(`alongside check "${a.name}" could not start`);
    state.alongside.push({ name: a.name, pid, statusFile, required: a.required, ...(a.output ? { output: a.output } : {}) });
    save(ctx, state);
  }
  save(ctx, state);
  const mirrorSpan = viewports.length > 1 && httpUrl(url) ? localSpan(ctx.work, "Readiness", "Viewport mirror") : null;
  const mirror = mirrorSpan ? await mirrorUp(ctx, state, url, viewports) : undefined;
  mirrorSpan?.(!!mirror);
  const stopped = await serviceFailure(ctx, r, watched);
  if (stopped) return failPreparation(stopped);
  for (const { name, child } of watched) {
    if (child.exitCode === 0) log(ctx, `✓ ${name} exited successfully`);
  }
  log(ctx, `✓ copy is up at ${url}`);
  const prepared: Prepared = { ok: true, url, ...(accessNotice ? { accessNotice } : {}), ...(mirror ? { mirror } : {}) };
  writeJson(preparedFile(ctx), prepared);
  return prepared;
}

/**
 * Runs the data script the repair wrote for this run (`prepare --data`) on the copy that is up, in the
 * recipe's environment without any service key, and copies the states it lists (`data.json` next to
 * it) to the work dir. Returns why it failed, or nothing.
 */
async function loadData(ctx: RunContext, r: Recipe, state: State, script: string, timeoutMs: number): Promise<string | undefined> {
  const file = resolve(script);
  if (!existsSync(file)) return `the data script ${file} does not exist`;
  const list = join(dirname(file), DATA_FILE);
  const states = readDataStates(list);
  if (!states.length || states.length !== entries(list)) return `${list} must list every data state, each with what and source`;
  const keyless = Object.fromEntries(r.access.map((a) => [a.name, undefined]));
  log(ctx, `▶ data for this test (${states.length} ${states.length === 1 ? "state" : "states"})`);
  const end = localSpan(ctx.work, "Prepare step", "Test data");
  const res = await captureSetup(ctx, state, "repair data script", [file], { ...env(ctx), ...keyless }, timeoutMs);
  if (res.stdout) appendFileSync(logFile(ctx), scrub(res.stdout));
  if (res.stderr) appendFileSync(logFile(ctx), scrub(res.stderr));
  end(!res.error && res.status === 0);
  if (timedOut(res)) return "the data script timed out";
  if (res.error || res.status !== 0) return `the data for this test did not load (exit ${res.status ?? res.signal ?? res.error?.message})`;
  writeFileSync(join(ctx.work, DATA_FILE), `${JSON.stringify(states, null, 2)}\n`);
  for (const d of states) log(ctx, `✓ data: ${d.what} (${d.source})`);
  return undefined;
}

/** How many entries a `data.json` has, valid or not. */
function entries(file: string): number {
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

/** The data states in a `data.json`, each with what and source; empty when it is missing or unreadable. */
export function readDataStates(file: string): DataState[] {
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .map((d) => ({ what: typeof d?.what === "string" ? d.what.trim() : "", source: typeof d?.source === "string" ? d.source.trim() : "" }))
      .filter((d) => d.what && d.source);
  } catch {
    return [];
  }
}

// Each cleanup command gets its full allowance even when an earlier command timed out.
const CLEANUP_MS = 10 * 60_000;

async function teardown(ctx: RunContext, r: Recipe): Promise<string[]> {
  const s = load(ctx);
  if (s?.tornDown) return [];
  const errors: string[] = [];
  const stop = async (groups: ProcessGroup[]) => {
    const pending = await stopGroups(groups);
    errors.push(...pending.map(({ name }) => `cleanup status unknown: "${name}" did not stop`));
    return new Set(pending.map(({ pid }) => pid));
  };
  if (s) {
    const active = s.active ? [s.active] : [];
    const checks = await stop([...s.alongside.filter((a) => !a.stopped), ...active]);
    // Retain check results across repeated finish calls, but never signal an already stopped PID again.
    for (const a of s.alongside) if (!checks.has(a.pid)) a.stopped = true;
    if (s.active && !checks.has(s.active.pid)) delete s.active;
    save(ctx, s);
  }

  if (s ? s.upDone : environmentMayBeUp(ctx)) {
    const down = await runStep(ctx, { name: "environment down", run: r.env.down }, CLEANUP_MS, undefined, env(ctx), "Teardown");
    if (!down.ok) errors.push(down.timedOut ? "cleanup status unknown: env.down timed out" : "env.down failed");
    else if (s) s.upDone = false;
  }
  if (s) {
    const services = await stop(s.services);
    s.services = s.services.filter(({ pid }) => services.has(pid));
    save(ctx, s);
  }
  // `docker rm` whether or not the block came up: a container must never outlive its run.
  for (const u of r.uses) {
    const result = await runCaptured("bash", ["-c", u.stop], { cwd: ctx.root, env: env(ctx), timeout: 60_000 });
    if (timedOut(result)) errors.push(`cleanup status unknown: removing building block "${u.kit}" timed out`);
    else if (result.error || result.status !== 0) errors.push(`building block "${u.kit}" was not removed`);
  }
  for (const c of r.cleanup) {
    const result = await runStep(ctx, c, CLEANUP_MS, undefined, env(ctx), "Teardown");
    if (result.timedOut) errors.push(`cleanup status unknown: cleanup "${c.name}" timed out`);
    else if (!result.ok) errors.push(`cleanup "${c.name}" failed`);
  }
  if (!s) errors.push("cleanup status unknown: run state is missing or invalid");
  else if (!errors.length) save(ctx, { ...s, tornDown: true });
  return errors;
}

function resumeAccess(ctx: RunContext, r: Recipe): Recipe {
  const file = join(ctx.work, "approved-access.json");
  if (existsSync(file)) {
    const proposed = r.access;
    r = { ...r, access: JSON.parse(readFileSync(file, "utf8")) as Access[] };
    useAccess(ctx, r, {}, proposed);
  } else {
    useAccess(ctx, r, takeKeys(undefined, r.access.map((a) => a.name)));
  }
  return r;
}

/**
 * `facts`: also write `work/facts.json` for the worker (spec rows "finish(n)", S-1): the document facts, the required
 * checks' exits and the teardown errors. `result.json`, the summary and the exit code stay exactly the same.
 * `pictures`: a base test that only takes before pictures. The base lacks the change, so a step recorded as failed can
 * still have its picture, and the recorded plan is not held against the answers. Every other rule stays. Only the worker
 * says so, never a file the tester or the PR's code could write.
 */
/** The worker reads the facts of a finish run with `--facts` from here. */
export const FACTS = "facts.json";

export async function finish(ctx: RunContext, r: Recipe, waitMs = 10 * 60_000, facts = false, pictures = false): Promise<Finished> {
  const receipt = join(ctx.work, FACTS);
  if (facts) rmSync(receipt, { force: true });
  mkdirSync(ctx.work, { recursive: true });
  const timing = snapshotTimings(ctx.work);
  async function saveResult(result: Finished, doc: string, rule: string[]) {
    // The facts come from the same filtered result the worker reads, so neither holds a credential.
    const safe = filterEvidence(result, scrub, "finish");
    await timing.ready();
    writeJson(join(ctx.work, "result.json"), { ...safe, timing: timing.result() });
    if (!facts) return;
    try {
      const v = safe.judged.verdict;
      const targets = [...(v?.goals ?? []), ...(v?.references ?? []).filter((r) => r.target)];
      const kind = v ? adjustedKind(v.verdict, v.checks, targets.some((g) => g.result === "missed"), targets.some((g) => g.result === "blocked")) : null;
      writeJson(receipt, {
        protocol: 2, run: ctx.run, doc, rule: rule.map(scrub), verdict: v, kind,
        required: safe.alongside.filter((a) => a.required).map(({ name, exit }) => ({ name, exit })),
        access: safe.judged.access ?? [], teardownErrors: safe.teardownErrors,
        ...(safe.prepareFailure && { prepareFailure: scrub(prepareMessage(safe.prepareFailure)) }),
      });
    } catch {
      // Without the file the worker counts this finish as not reported (BLOCKED); the summary and exit stay as they are.
      process.stderr.write("Could not store the finish facts.\n");
    }
  }
  r = resumeAccess(ctx, r);
  const state = load(ctx);
  if (state?.prepareFailure) {
    const prepareFailure = state.prepareFailure;
    const teardownErrors = await timing.during(() => teardown(ctx, r));
    const judged: Judged = { verdict: null, outcome: "BLOCKED", problems: [prepareMessage(prepareFailure)] };
    const result: Finished = { judged, outcome: "BLOCKED", alongside: [], teardownErrors, prepareFailure };
    await saveResult(result, "none", []);
    return result;
  }
  const pdd = resolvePdd(ctx, r);
  const checks = state?.alongside ?? [];
  const until = performance.now() + waitMs;
  while (left(until) && checks.some((a) => a.required && !a.stopped && !existsSync(a.statusFile) && alive(a.pid))) {
    await sleep(Math.min(250, left(until)));
  }
  // Before teardown stops them: whether a service gespann started went away after the last flag switch.
  const flagNotes = flagSwitchNotes(ctx.work);
  if (flagScanFailed(ctx)) flagNotes.push("gespann could not scan the PR diff for feature flags; only flags the tester found in the code were judged.");
  const file = join(ctx.out, "verdict.json");
  let raw: string | null;
  let judged: Judged;
  let alongside: Finished["alongside"];
  let teardownErrors: string[] = [];
  try {
    alongside = checks.map((a) => {
      const text = existsSync(a.statusFile) ? readFileSync(a.statusFile, "utf8").trim() : "";
      return { name: a.name, exit: /^\d{1,3}$/.test(text) ? Number(text) : null, required: a.required };
    });
    const issues = linkedIssues(ctx);
    const images = referenceImages(ctx.work);
    const progress = readIfPresent(join(ctx.work, "progress.json"));
    raw = readIfPresent(file) ?? null;
    judged = judge(
      raw,
      (f) => proofOk(join(ctx.out, f)),
      issues.map((i) => i.ref),
      flagKeys(ctx),
      images.map((i) => i.file),
      focusChecks(progress),
      { ...(pictures ? {} : { progress, observedProgress: readIfPresent(join(ctx.work, "progress-observed.json")) }), settled: settledVerdict(ctx.work), diff: diffLines(ctx), pddUsable: Boolean(pdd && pdd.usable > 0) },
    );
    // Each goal links to its issue, on GitHub or in Linear.
    for (const g of judged.verdict?.goals ?? []) {
      const url = issues.find((i) => i.ref.trim().toLowerCase() === g.issue.trim().toLowerCase())?.url;
      if (url) g.url = url;
    }
    for (const r of judged.verdict?.references ?? []) {
      const from = images.find((i) => i.file === r.image)?.from;
      if (from) r.from = from;
    }
  } finally {
    teardownErrors = await timing.during(() => teardown(ctx, r));
  }
  if (flagNotes.length) judged.flagNotes = flagNotes;
  const rule = [...judged.problems];
  const failedRequired = alongside.filter((a) => a.required && a.exit !== 0);
  let outcome = judged.outcome;
  if (failedRequired.length) {
    outcome = "FAIL";
    judged.problems.push(...failedRequired.map((a) => `alongside check "${a.name}" ${a.exit === null ? "did not finish" : `exited ${a.exit}`}`));
  }
  proxyCounts(ctx, r);
  const access = readAccess(ctx.work);
  if (access.length) judged.access = access;
  // A blocked check is part of the evidence both current and previous workers reconcile.
  // No repair hint: changing the copy cannot approve a key. A genuine failure still stands.
  const withheld = access.filter((u) => u.withheld);
  if (judged.verdict && withheld.length) {
    for (const u of withheld) {
      const expect = `Test the change with the real ${u.about} service (${u.name})`;
      const observed = `The service ran as a fake. ${u.why}`;
      if (!judged.verdict.checks.some((c) => c.expect === expect && c.result === "blocked" && c.observed === observed)) {
        judged.verdict.checks.push({ expect, result: "blocked", observed });
      }
    }
    if (outcome !== "FAIL") outcome = "BLOCKED";
    judged.verdict.verdict = judged.outcome = outcome;
    writeJson(file, judged.verdict);
  }
  // The app may hide an error a stand-in answered, so a call one does not cover never leaves a PASS.
  const uncovered = uncoveredChecks(ctx, r);
  if (judged.verdict && uncovered.length && (outcome === "PASS" || outcome === "BLOCKED")) {
    const checks = judged.verdict.checks;
    checks.push(...uncovered.filter((u) => !checks.some((c) => c.expect === u.expect && c.observed === u.observed)));
    judged.verdict.verdict = judged.outcome = outcome = "BLOCKED";
    writeJson(file, judged.verdict);
  }
  const data = readDataStates(join(ctx.work, DATA_FILE));
  if (data.length) judged.data = data;
  if (judged.verdict && pdd) judged.pdd = pdd;
  const measured = readMeasured(ctx.out);
  if (measured) {
    const origin = (u: string | undefined) => { try { return u ? new URL(u).origin : undefined; } catch { return undefined; } };
    const other = !!state?.url && origin(state.url) !== origin(measured.url);
    judged.measured = { ...measured, ...(other ? { otherOrigin: true } : {}) };
  }
  const result: Finished = { judged, alongside, outcome, teardownErrors };
  await saveResult(result, raw === null ? "none" : !judged.verdict ? "unreadable" : rule.length ? "rejected" : "valid", rule);
  return result;
}

/** One blocked check per host block that got calls it does not cover, apart from those the recipe ignores. */
function uncoveredChecks(ctx: RunContext, r: Recipe): Check[] {
  return r.uses.filter((u) => u.host).flatMap((u): Check[] => {
    const calls = new Map<string, number>();
    for (const m of readUncovered(ctx.work, u.kit)) {
      if (m.ignored) continue;
      const call = m.method === "WEBHOOK" ? `webhook ${m.path} (${m.why})` : `${m.method} ${m.path} (${m.why})`;
      calls.set(call, (calls.get(call) ?? 0) + 1);
    }
    if (!calls.size) return [];
    const list = [...calls].map(([call, n]) => `${call}${n > 1 ? `, ${n} times` : ""}`);
    const shown = list.slice(0, 5).join("; ") + (list.length > 5 ? `; and ${list.length - 5} more` : "");
    return [{
      expect: `The app's calls to ${u.about} work on the copy`,
      result: "blocked",
      observed: `The building block \`${u.kit}\` stood in for it and does not cover: ${shown}. This is a gap of the test copy, not a fault of the change.`,
      fix: `cover these calls with a fake of the recipe's own instead of the building block ${u.kit}, or list them in its \`ignore\` option when no test depends on them`,
    }];
  });
}

function resolvePdd(ctx: RunContext, r: Recipe): PddSource | undefined {
  if (!hasPddReport(r.pdd)) return undefined;
  const saved = readPddState(ctx.work);
  const expectedOrigin = r.pdd.ci ? "ci" : "commit";
  if (saved && saved.file === pddConfigFile(r.pdd) && saved.origin === expectedOrigin) return saved;
  return loadPdd(r.pdd, { repoDir: ctx.root, base: ctx.base, work: ctx.work }).source;
}

function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** What the orchestrator kept from the first test when the second only reruns blocked checks. */
function settledVerdict(work: string): Record<string, unknown> | undefined {
  try {
    const raw = readIfPresent(join(work, SETTLED));
    if (raw === undefined) return undefined;
    const settled: unknown = JSON.parse(raw);
    if (typeof settled === "object" && settled !== null && !Array.isArray(settled)) return settled as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The linked issues the tester was given (`issues.json` in the work dir, written by the orchestrator). */
function linkedIssues(ctx: RunContext): { ref: string; url?: string }[] {
  const file = join(ctx.work, "issues.json");
  if (!existsSync(file)) return [];
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as { ref?: unknown; url?: unknown }[];
    if (!Array.isArray(list)) return [];
    return list
      .map((i) => ({ ref: String(i?.ref ?? ""), ...(typeof i?.url === "string" && /^https?:\/\//.test(i.url) ? { url: i.url } : {}) }))
      .filter((i) => i.ref);
  } catch {
    return [];
  }
}

/** The run a work dir belongs to, as `prepare` left it there. */
export function contextOf(work: string): RunContext {
  const file = join(work, "context.json");
  if (!existsSync(file)) throw new Error(`${work} is no work dir of a prepared run`);
  return JSON.parse(readFileSync(file, "utf8")) as RunContext;
}

/**
 * Switches one feature flag on the running copy with the recipe's `flags.switch`, in the recipe's
 * environment plus GESPANN_FLAG and GESPANN_FLAG_STATE. The tester calls it as `gespann verify flag`.
 */
export async function switchFlag(ctx: RunContext, r: Recipe, key: string, state: "on" | "off"): Promise<{ ok: boolean; output: string }> {
  r = resumeAccess(ctx, r);
  if (!r.flags?.switch) return { ok: false, output: "the recipe has no flags.switch" };
  // The orchestrator's keys went with prepare: a switch that restarts the app restarts it on the fake.
  // The copy came up real; the result says once that what follows a switch may not have been.
  const NOTE = "; a feature-flag switch ran without the key, so checks after it may have used the fake";
  // A proxied service keeps its key in the proxy, which a restart of the app does not touch.
  const lost = (u: AccessUse) => u.real && !keyEnv[u.name] && !u.why.endsWith(NOTE) && !r.access.some((a) => a.name === u.name && a.proxy);
  const uses = readAccess(ctx.work);
  if (uses.some(lost)) {
    const noted = uses.map((u) => (lost(u) ? { ...u, why: `${u.why}${NOTE}` } : u));
    writeFileSync(join(ctx.work, ACCESS_FILE), `${JSON.stringify(noted, null, 2)}\n`);
  }
  // The services gespann started, before and after the switch: the result notes a switch that stopped or replaced one.
  const switches = afterLastSwitch(ctx.work);
  const before = servicesStillRunning(load(ctx)?.services ?? []);
  log(ctx, `▶ flag ${key} ${state}`);
  // A switch that restarts the app leaves it running: no pipes it could hold.
  const res = await runCaptured("bash", ["-c", r.flags.switch], { cwd: ctx.root, env: { ...env(ctx), GESPANN_FLAG: key, GESPANN_FLAG_STATE: state }, timeout: 10 * 60_000 });
  const output = scrub(`${res.stdout ?? ""}${res.stderr ?? ""}`);
  if (output) appendFileSync(logFile(ctx), output);
  const ok = !res.error && res.status === 0;
  log(ctx, `${ok ? "✓" : "✗"} flag ${key} ${state}${ok ? "" : ` (exit ${res.status ?? res.signal ?? res.error?.message})`}`);
  const running = servicesStillRunning(before);
  const stopped = [...new Set(before.filter((g) => !running.some((x) => x.pid === g.pid)).map((g) => g.name))];
  const done: FlagSwitch = { flag: key, state, ok, stopped, running };
  writeJson(join(ctx.work, FLAG_SWITCHES), [...switches, done]);
  if (!stopped.length) return { ok, output };
  const note = `Note: ${duringNote(done)} Say so in your report, naming them.`;
  log(ctx, note);
  return { ok, output: `${output.trimEnd()}${output.trim() ? "\n" : ""}${note}\n` };
}

const FLAG_SWITCHES = "flag-switches.json";
/**
 * One `gespann verify flag` call: whether its command succeeded, the services gespann started that exited while it
 * ran, those still running right after it, and those of them that exited before the next switch or the end of the
 * test (`later`). gespann sees only when a process exited, not why: the notes say when, never that the switch did it.
 */
interface FlagSwitch { flag: string; state: "on" | "off"; ok?: boolean; stopped: string[]; running: ProcessGroup[]; later?: string[] }

/** The command, as the notes name it: a failed one may not have switched the flag at all. */
const switchCommand = (s: FlagSwitch) => s.ok === false ? `the failed command to switch the feature flag ${s.flag} ${s.state}` : `the command switching the feature flag ${s.flag} ${s.state}`;
const duringNote = (s: FlagSwitch) => `While ${switchCommand(s)} ran, ${s.stopped.join(", ")} (started by gespann) exited or restarted, so the flag states may not have run against the same services.`;
const laterNote = (s: FlagSwitch) => `After ${switchCommand(s)} returned, ${(s.later ?? []).join(", ")} (started by gespann) exited or restarted before the next switch or the end of the test, so the flag states may not have run against the same services.`;

function readFlagSwitches(work: string): FlagSwitch[] {
  const list = readRunJson<unknown>(join(work, FLAG_SWITCHES));
  const group = (g: ProcessGroup) => typeof g?.name === "string" && Number.isSafeInteger(g.pid) && g.pid > 1;
  const names = (v: unknown) => Array.isArray(v) && v.every((n) => typeof n === "string");
  return Array.isArray(list)
    ? list.filter((s): s is FlagSwitch => typeof s?.flag === "string" && (s.state === "on" || s.state === "off")
      && (s.ok === undefined || typeof s.ok === "boolean") && names(s.stopped) && (s.later === undefined || names(s.later)) && Array.isArray(s.running) && s.running.every(group))
    : [];
}

/** The switches so far, the last one with the services that were running after it and are gone now. */
function afterLastSwitch(work: string): FlagSwitch[] {
  const switches = readFlagSwitches(work);
  const last = switches.at(-1);
  if (last) {
    const alive = servicesStillRunning(last.running);
    const gone = last.running.filter((g) => !alive.some((a) => a.pid === g.pid)).map((g) => g.name);
    last.later = [...new Set([...(last.later ?? []), ...gone])];
  }
  return switches;
}

/**
 * Neutral notes for the result: services gespann started that exited while a flag switch command ran, or after it
 * and before the next switch or the end of the test. One appears exactly when such an exit was seen, never
 * otherwise, and it changes no outcome: a process does not tell which dependencies the app used before and after a
 * switch (a proxied or faked service, a real one), nor whether the switch stopped it, so gespann only says when.
 */
function flagSwitchNotes(work: string): string[] {
  const notes = afterLastSwitch(work).flatMap((s) => [...(s.stopped.length ? [duringNote(s)] : []), ...(s.later?.length ? [laterNote(s)] : [])]);
  return [...new Set(notes)];
}

/** The feature flags found in the PR's diff (`flag-changes.json` in the work dir, written with the tester's prompt). */
/** The checks the tester marked focus in progress.json: they show what the PR changes. */
function focusChecks(progress: string | undefined): string[] {
  if (progress === undefined) return [];
  try {
    const p = JSON.parse(progress) as { checks?: unknown };
    if (!Array.isArray(p.checks)) return [];
    return p.checks.flatMap((c: unknown) => {
      const e = c as { expect?: unknown; focus?: unknown } | null;
      return e && e.focus === true && typeof e.expect === "string" ? [e.expect] : [];
    });
  } catch {
    return [];
  }
}

/** The PR's added and deleted lines, as the prompt tool wrote them; undefined when git could not read the diff. */
function diffLines(ctx: RunContext): string[] | undefined {
  const lines = readRunJson<unknown>(join(ctx.work, DIFF_LINES));
  return Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string") : undefined;
}

/** The prompt tool writes `null` to flag-changes.json when git could not read the PR's diff. */
function flagScanFailed(ctx: RunContext): boolean {
  return readRunJson<unknown>(join(ctx.work, FLAG_CHANGES)) === null;
}

function flagKeys(ctx: RunContext): string[] {
  const file = join(ctx.work, FLAG_CHANGES);
  if (!existsSync(file)) return [];
  try {
    const list = JSON.parse(readFileSync(file, "utf8")) as { key?: unknown }[];
    return Array.isArray(list) ? list.map((f) => String(f?.key ?? "")).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** A proof file exists; an image must also start like a PNG, JPEG, GIF or WebP. */
export function proofOk(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (!/\.(png|jpe?g|gif|webp)$/i.test(path)) return true;
    const head = Buffer.alloc(12);
    const fd = openSync(path, "r");
    const n = readSync(fd, head, 0, 12, 0);
    closeSync(fd);
    const hex = head.subarray(0, n).toString("hex");
    const text = head.subarray(0, n).toString("latin1");
    return hex.startsWith("89504e470d0a1a0a") || hex.startsWith("ffd8ff") || text.startsWith("GIF87a") || text.startsWith("GIF89a") || (n === 12 && text.startsWith("RIFF") && text.slice(8, 12) === "WEBP");
  } catch {
    return false;
  }
}

function simulatorBundle(url: string): string | undefined {
  return /^ios-simulator:\/\/([A-Za-z0-9][A-Za-z0-9.-]*)$/.exec(url)?.[1];
}

/** Where the tester finds the copy. */
export function isCopyUrl(url: string): boolean {
  return Boolean(httpUrl(url) ?? tcpUrl(url) ?? simulatorBundle(url));
}

/** How `screenshot` tries to capture the screen, first try first. */
export function screenshotTries(file: string, platform: NodeJS.Platform = process.platform, display = process.env.DISPLAY || ":0"): string[] {
  const q = JSON.stringify(resolve(file));
  // A Mac: the booted iOS Simulator's screen (what the tester drives), else the whole desktop.
  if (platform === "darwin") return [`xcrun simctl io booted screenshot --type=png ${q}`, `screencapture -x -t png ${q}`];
  return [
    `import -display ${display} -window root -trim +repage ${q}`,
    `scrot -o ${q}`,
    `ffmpeg -loglevel error -y -f x11grab -i ${display} -frames:v 1 ${q}`,
    `xwd -root -display ${display} | convert xwd:- ${q}`,
  ];
}

/**
 * Saves a PNG of the sandbox screen. Tries the tools a Linux desktop usually has, or on a Mac the iOS
 * Simulator. The empty screen around a browser window smaller than the screen (a phone size) is cut off.
 * With the mirror on screen, every size is also saved on its own (`<file>.size-<id>.png`, sizes.ts).
 */
export function screenshot(file: string): boolean {
  const work = join(dirname(resolve(file)), "..", "work");
  const end = existsSync(join(work, "context.json")) ? localSpan(work, "Screenshot", basename(file)) : null;
  const ok = capture(file);
  end?.(ok);
  return ok;
}

function capture(file: string): boolean {
  const full = resolve(file);
  const out = dirname(full);
  mkdirSync(out, { recursive: true });
  const stage = mkdtempSync(join(out, ".gespann-shot-"));
  const display = process.env.DISPLAY || ":0";
  const staged = join(stage, basename(full));
  const mac = process.platform === "darwin";
  try {
    if (!mac && cutSizes(full, display, stage)) return true;
    for (const t of screenshotTries(staged, process.platform, display)) {
      rmSync(staged, { force: true });
      const r = spawnSync("bash", ["-c", t], { env: { ...process.env, DISPLAY: display }, timeout: 20_000 });
      if (r.status !== 0 || !existsSync(staged)) continue;
      renameSync(staged, full);
      if (!mac) removeStaleSizeCrops(full);
      return true;
    }
    return false;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
