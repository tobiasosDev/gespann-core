import { outputFilter } from "./verify/output.ts";
import { flushTimings, writeProgress } from "./verify/timings.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { adapterFor, adapters } from "./adapters/index.ts";
import type { Agent } from "./adapters/types.ts";
import { runHook } from "./hook.ts";
import { hooksInstalled, installHooks, uninstallHooks } from "./install.ts";
import { liteCommand, liteHelp } from "./lite.ts";
import { gitOk, repoRoot } from "./util.ts";
import { isTesterAgent, runAgent, TESTER_AGENTS } from "./verify/agents.ts";
import { renderPlan, triggered } from "./verify/plan.ts";
import { PROMPT_KINDS, type PromptKind, promptFor } from "./verify/prompt.ts";
import { loadRecipe, RECIPE_PATH, recipeLine } from "./verify/recipe.ts";
import { startMirror } from "./verify/mirror.ts";
import { blockEnv, startBlock } from "./verify/blocks.ts";
import { hostKits } from "./verify/kits.ts";
import { PRESETS, type ProxyConfig, startProxy } from "./verify/proxy.ts";
import { measure, measureLine, parseMeasureArgs } from "./verify/measure.ts";
import { contextOf, FACTS, finish, prepare, readEnvFile, type RunContext, screenshot, switchFlag } from "./verify/run.ts";
import { VIEWPORTS, viewportsOf } from "./verify/viewports.ts";

const VERSION = "0.3.2";

interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

const BOOL = new Set(["yes", "help", "version", "fork", "build", "follow", "validate-copy", "headless", "pictures"]);

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: Object.create(null) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const k = a.slice(2, eq === -1 ? undefined : eq);
    const v = eq === -1 ? undefined : a.slice(eq + 1);
    const next = argv[i + 1];
    if (v !== undefined) out.flags[k] = v;
    else if (!BOOL.has(k) && next !== undefined && !next.startsWith("--")) out.flags[k] = argv[++i] as string;
    else out.flags[k] = true;
  }
  return out;
}

function need(v: string | undefined, what: string): string {
  if (!v) throw new Error(`missing ${what}`);
  return v;
}

const say = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function agentsOf(args: Args): Agent[] {
  const v = args.flags.agents;
  return (typeof v === "string" ? v : "claude,codex").split(",").map((a) => adapterFor(a.trim()).agent);
}

async function cmdInit(root: string, args: Args) {
  const agents = agentsOf(args);
  say(`Stop hook for: ${agents.join(", ")} (${agents.map((a) => adapters[a].configPath).join(", ")})`);
  if (!args.flags.yes && !(await confirm("Install the hooks?"))) {
    say("Nothing written. Re-run with --yes to accept.");
    return;
  }
  for (const a of agents) say(`installed ${installHooks(root, adapters[a])}`);
  if (agents.includes("codex")) say("Codex runs new project hooks only after you trust them: open Codex in this repo and run /hooks once.");
}

function cmdRecipe(root: string, args: Args) {
  const file = args.flags.file === undefined ? join(root, RECIPE_PATH) : need(str(args, "file"), "--file value");
  let recipe;
  try {
    recipe = loadRecipe(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new Error(`recipe file ${file} does not exist. Create ${RECIPE_PATH} or pass --file <path>. See https://github.com/tobiasosDev/gespann-core/blob/main/docs/recipe.md`);
  }
  if (args._[1] !== "trigger") return say(renderPlan(recipe));
  const list = (k: string) => (typeof args.flags[k] === "string" ? (args.flags[k] as string).split(",").filter(Boolean) : []);
  const changed = readFileSync(0, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  const t = triggered(recipe.trigger, { base: need(typeof args.flags.base === "string" ? args.flags.base : undefined, "--base"), labels: list("labels"), changed });
  say(`${t.run ? "run" : "skip"}: ${t.reason}`);
  if (!t.run) process.exitCode = 1;
}

function str(args: Args, k: string): string | undefined {
  const v = args.flags[k];
  return typeof v === "string" ? v : undefined;
}

/** Run dirs live outside the checkout: ~/gespann/runs/<run>/{work,out}. `last` points at the newest. */
function runContext(root: string, args: Args, fresh: boolean): RunContext {
  const runs = join(homedir(), "gespann", "runs");
  const lastFile = join(runs, "last");
  const run = str(args, "run") ?? (fresh ? randomBytes(6).toString("hex") : existsSync(lastFile) ? readFileSync(lastFile, "utf8").trim() : "");
  if (!/^[0-9a-f]{12}$/.test(run)) throw new Error("missing --run (12 hex characters), and no earlier prepare to continue");
  const dir = str(args, "dir") ?? join(runs, run);
  const rev = (r: string | undefined) => (r && /^[0-9a-f]{40}$/.test(r) ? r : (gitOk(root, ["rev-parse", r ?? "HEAD"])?.trim() ?? r ?? ""));
  const recipeFile = resolve(str(args, "recipe") ?? join(root, RECIPE_PATH));
  if (fresh) {
    mkdirSync(runs, { recursive: true });
    writeFileSync(lastFile, `${run}\n`);
  }
  return { root, recipeFile, pr: str(args, "pr") ?? "0", head: rev(str(args, "head")), base: rev(str(args, "base")), run, work: join(dir, "work"), out: join(dir, "out") };
}

/**
 * `verify recipe` and `verify prompt`, for the orchestrator: they need no git checkout. A prompt is
 * printed exactly as the function returns it (each ends with a newline already); a newline is added
 * only to one that does not.
 */
function cmdVerifyTool(args: Args): void {
  if (args._[1] === "recipe") return say(recipeLine(need(str(args, "recipe"), "--recipe"), str(args, "startup-original")));
  const kind = args._[2] as PromptKind;
  if (!PROMPT_KINDS.includes(kind)) throw new Error(`usage: gespann verify prompt ${PROMPT_KINDS.join("|")} --input <file.json>`);
  const input = JSON.parse(readFileSync(need(str(args, "input"), "--input"), "utf8")) as Record<string, unknown>;
  const text = promptFor(kind, input);
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** `--sizes phone-s,desktop`: known screen sizes in preset order; an unknown one is an error. */
function sizes(args: Args) {
  const list = (str(args, "sizes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = list.filter((id) => !VIEWPORTS.some((v) => v.id === id));
  if (unknown.length) throw new Error(`unknown screen size ${unknown.join(", ")}; known: ${VIEWPORTS.map((v) => v.id).join(", ")}`);
  return viewportsOf(list.join(","));
}

/** `gespann mirror`: the copy at every size side by side until stopped; prints and writes `{"url"}`. */
async function cmdMirror(args: Args) {
  const m = await startMirror({ target: need(str(args, "url"), "--url"), viewports: sizes(args), ...(str(args, "notes") ? { notes: str(args, "notes") as string } : {}), ...(str(args, "layout") ? { layout: str(args, "layout") as string } : {}), ...(str(args, "port") ? { port: Number(str(args, "port")) } : {}) });
  const line = JSON.stringify({ url: m.url });
  const out = str(args, "out");
  if (out) writeFileSync(out, `${line}\n`);
  say(line);
  const stop = () => void m.close().then(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/** Ends the process once stdout has its last line, whatever else still holds the event loop. */
function exitAfterOutput(code: number): Promise<never> {
  return new Promise(() => process.stdout.write("", () => process.exit(code)));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * `gespann verify proxy --config f --url-file f`: one service's recording proxy for a run, key on stdin
 * (started by prepare). `gespann proxy <preset> --recordings dir [--key-env NAME]`: the same by hand, to
 * record answers into the repo while the app runs against it.
 */
async function cmdProxy(args: Args, internal: boolean) {
  let cfg: ProxyConfig;
  let secret: string;
  if (internal) {
    // `--config -`: the configuration and the key in one document on stdin. A parse error must not echo it.
    const input = await readStdin();
    let both: { cfg: ProxyConfig; secret: string } | undefined;
    if (str(args, "config") === "-") {
      try { both = JSON.parse(input) as { cfg: ProxyConfig; secret: string }; }
      catch { throw new Error("Could not read the proxy configuration"); }
    }
    secret = both ? both.secret : input;
    const redact = outputFilter([secret]);
    process.setUncaughtExceptionCaptureCallback((err) => {
      process.stderr.write(redact(err.message) + "\n", () => process.exit(1));
    });
    try { cfg = both ? both.cfg : JSON.parse(readFileSync(need(str(args, "config"), "--config"), "utf8")) as ProxyConfig; }
    catch { throw new Error("Could not read the proxy configuration"); }
  } else {
    const preset = args._[1] ? PRESETS[args._[1]] : undefined;
    if (args._[1] && !preset) throw new Error(`unknown preset ${args._[1]}; known: ${Object.keys(PRESETS).join(", ")}`);
    const dir = need(str(args, "recordings"), "--recordings");
    const keyEnv = str(args, "key-env");
    secret = keyEnv ? (process.env[keyEnv] ?? "") : "";
    if (keyEnv && !secret) throw new Error(`${keyEnv} is not set`);
    cfg = {
      name: args._[1] ?? "service",
      upstream: str(args, "upstream") ?? need(preset?.upstream, "--upstream"),
      auth: str(args, "auth") ?? need(preset?.auth, "--auth"),
      live: secret ? "miss" : "none",
      budget: args.flags.budget === undefined ? 1000 : Number(str(args, "budget")?.trim() || NaN),
      ignore: (str(args, "ignore") ?? "").split(",").filter(Boolean),
      read: [resolve(dir)],
      write: resolve(dir),
      ...(str(args, "port") ? { port: Number(str(args, "port")) } : {}),
    };
  }
  if (!Number.isInteger(cfg.budget) || cfg.budget < 0) throw new Error("--budget: a whole number of real calls");
  const p = await startProxy(cfg, secret).catch((err: Error) => { throw new Error(outputFilter([secret])(err.message)); });
  const urlFile = str(args, "url-file");
  if (urlFile) writeFileSync(urlFile, `${p.url}\n`);
  say(JSON.stringify({ url: p.url, live: cfg.live }));
  // Recordings are written synchronously, so nothing is lost; a call still waiting on the provider ends with the run.
  const stop = () => process.exit(0);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/** `gespann verify block <name>`: one of the host's building blocks for a run (started by prepare). */
async function cmdBlock(args: Args) {
  const name = need(args._[2], "the block's name");
  const block = hostKits().find((b) => b.name === name);
  if (!block) throw new Error(`no building block "${name}" in GESPANN_BLOCKS`);
  const work = need(process.env.GESPANN_WORK, "GESPANN_WORK");
  const envFile = process.env.GESPANN_ENV;
  const b = await startBlock({
    block,
    options: JSON.parse(str(args, "options") ?? "{}") as Record<string, string>,
    work,
    env: () => ({ ...process.env, ...(envFile ? readEnvFile(envFile) : {}) }),
    log: say,
  });
  const file = need(str(args, "vars-file"), "--vars-file");
  // Renamed into place: the ready check must never read half of it.
  writeFileSync(`${file}.tmp`, blockEnv(block, b.url));
  renameSync(`${file}.tmp`, file);
  say(`${block.name} answers at ${b.url}`);
  const stop = () => process.exit(0);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

async function cmdVerify(root: string, args: Args) {
  const sub = args._[1];
  if (sub === "prepare") {
    const ctx = runContext(root, args, true);
    const previous = str(args, "previous-attempt");
    if (previous) ctx.previousAttempt = resolve(previous);
    const p = await prepare(ctx, loadRecipe(ctx.recipeFile), sizes(args), str(args, "keys"), args.flags.fork === true, str(args, "data"), args.flags["validate-copy"] === true);
    // Older runners also report readiness failures but cannot build or check a startup repair.
    say(JSON.stringify({ ...p, protocol: 2, run: ctx.run, work: ctx.work, out: ctx.out, ...(p.prepareFailure && { startupRepair: true }) }));
    // Flush pending span writes briefly before exiting, so finish sees them on fast runs.
    await flushTimings();
    // The copy runs on without this process: a handle a recipe's daemon left open must not keep the
    // command running, or the orchestrator waits for it until its timeout.
    return exitAfterOutput(p.ok ? 0 : 1);
  }
  if (sub === "finish") {
    const ctx = runContext(root, args, false);
    const wait = Number(str(args, "wait") ?? 600);
    const facts = args.flags.facts === true;
    // An earlier finish's facts must never stand for this one, also when the recipe does not load.
    if (facts) rmSync(join(ctx.work, FACTS), { force: true });
    const f = await finish(ctx, loadRecipe(ctx.recipeFile), wait * 1000, facts, args.flags.pictures === true);
    say(JSON.stringify({ outcome: f.outcome, problems: f.judged.problems, notes: f.judged.notes, alongside: f.alongside, teardownErrors: f.teardownErrors, ...(f.prepareFailure ? { prepareFailure: f.prepareFailure } : {}), run: ctx.run }));
    if (f.outcome === "FAIL" || f.teardownErrors.length) process.exitCode = 1;
    return;
  }
  if (sub === "flag") {
    const [key, state] = [args._[2], args._[3]];
    if (!key || (state !== "on" && state !== "off")) throw new Error("usage: gespann verify flag <key> on|off --work <work dir>");
    const ctx = contextOf(need(str(args, "work"), "--work"));
    const f = await switchFlag(ctx, loadRecipe(ctx.recipeFile), key, state);
    if (f.output) process.stdout.write(f.output);
    say(f.ok ? `flag ${key} is ${state} on the copy` : `could not switch flag ${key} ${state}`);
    if (!f.ok) process.exitCode = 1;
    return;
  }
  throw new Error("usage: gespann verify prepare|finish|flag|recipe|prompt [--recipe f] [--pr n --head sha --base sha] [--run id]");
}

const HELP = `gespann ${VERSION}: acceptance testing for coding agents (Claude Code, Codex)

  init [--yes] [--agents claude,codex]   install the stop hook
  uninstall [--agents claude,codex]      remove gespann's hooks, keep all others
  status                                 which hooks are installed

  recipe [--file f]                      validate .gespann/verify.yml and print the run plan
  recipe trigger --base b [--labels a,b] [--file f] < changed-files
                                         exit 0 when the PR runs, 1 when it does not

  verify prepare [--recipe f] [--pr n --head sha --base sha] [--sizes phone-s,desktop] [--keys f] [--fork] [--data script] [--validate-copy]
                                         bring the copy up; prints {"ok","url","mirror","run","work","out"}
                                         (two sizes or more also start the mirror; --fork: a PR from a fork,
                                         every outside service runs as a fake; --data: a script that sets up
                                         data for this run on the running copy, data.json next to it)
                 [--run id] [--dir d]
  verify finish [--recipe f] [--pr n --head sha --base sha] [--run id] [--dir d] [--wait s] [--facts] [--pictures]
                                         wait for alongside checks, judge verdict.json, tear down
                                         (--pictures: a base test that only takes before pictures,
                                         judged without the plan in progress.json)
  verify recipe --recipe f               check a recipe; prints {"ok","timeout","prompt"} or {"ok":false,"error"}
  verify flag <key> on|off --work dir    switch one feature flag on the running copy (for the tester)
  verify prompt <tester|base|setup|repair|suggest|release> --input f.json
                                         print an agent prompt (used by the orchestrator)
  verify proxy --config f --url-file f   one outside service's recording proxy for a run, key on stdin
                                         (started by verify prepare)
  verify block <name> --options json --vars-file f
                                         one building block of the host (GESPANN_BLOCKS) for a run
                                         (started by verify prepare)
  proxy <anthropic|openai|openrouter|mistral> --recordings dir [--key-env NAME] [--budget n] [--port n] [--ignore paths] [--url-file f]
  proxy --upstream u --auth bearer|<header> --recordings dir [--key-env NAME]
                                         answer an HTTP API from recordings in dir; with --key-env, a call
                                         without one goes to the real API and is recorded (until stopped)
  mirror --url u --sizes phone-s,desktop [--notes f] [--layout f] [--out f] [--port n]
                                         show the copy at every size side by side; what you do in
                                         one size happens in all (until stopped)
  agent <claude|copilot|grok> --prompt f --last f --log f [--key-file f] [--model m] [--effort e]
                                         run one agent step with a tester agent other than Codex
                                         (used by the orchestrator)
  shot <file.png>                        save a screenshot of the desktop (for the tester)
  progress <work>                        timestamp and save tester progress from JSON on stdin
  batch <work> <out> [--url u] [--viewport WxH] [--file f] [--headless]
                                         run batched browser checks from JSON (stdin or --file),
                                         updating progress.json and saving screenshots (for the tester)
  measure <out> --url u --what text --expect faster|not_slower [--method m] [-H "Name: value"]... [--data body] [-n 100] [-c 4]
                                         time one request n times, c at a time, on the copy; writes
                                         p50, p99 and successes to <out>/measure.json (for the tester)
  repair-github-secret <field>           replace an overridden GitHub App field on the current key
  rotate-secrets                         migrate stored credentials with the services stopped
  serve                                  run the gespann web service (see docs/self-host.md)

  lite start [--port 3737] [--root ~] [--source dir|git-url] [--build]
                                         gespann lite on this machine (only Docker needed): UI,
                                         MCP and sandboxes for repositories under --root
  lite stop                              remove the container (data stays)
  lite status                            show the container state
  lite logs [--follow] [--tail n]         show the container log
  --help                                 show this help
  --version                              show the installed version

Agents call: gespann hook <claude|codex> stop`;

export async function main(argv: string[]): Promise<void> {
  if (argv[0] === "measure") return say(measureLine(await measure(parseMeasureArgs(argv.slice(1)))));
  const args = parseArgs(argv);
  const cmd = args._[0];
  if (args.flags.version || cmd === "version") return say(VERSION);
  if (cmd === "lite") {
    if (args._[2]) throw new Error(`unexpected argument ${args._[2]}; see gespann lite --help`);
    if (args.flags.help === true || (!args._[1] && Object.keys(args.flags).length === 0)) return say(liteHelp(args._[1]));
    return liteCommand(args._[1], args.flags, say);
  }
  if (!cmd || cmd === "help" || args.flags.help) return say(HELP);
  if (cmd === "hook") return runHook(need(args._[1], "agent"), need(args._[2], "event"));
  if (cmd === "progress") return writeProgress(need(args._[1], "work directory"), readFileSync(0, "utf8"));
  if (cmd === "batch") {
    const work = need(args._[1], "work directory");
    const out = need(args._[2], "out directory");
    const file = str(args, "file");
    const raw = file ? readFileSync(file, "utf8") : await readStdin();
    if (!raw.trim()) throw new Error("batch plan JSON is required on stdin or via --file");
    const { runBatch } = await import("./verify/batch.ts");
    const url = str(args, "url");
    const viewport = str(args, "viewport");
    const report = await runBatch(JSON.parse(raw), {
      work,
      out,
      ...(url ? { url } : {}),
      ...(viewport ? { viewport } : {}),
      ...(args.flags.headless === true ? { headless: true } : {}),
    });
    say(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }
  if (cmd === "shot") {
    const ok = screenshot(need(args._[1], "file"));
    await flushTimings();
    if (!ok) throw new Error("no screenshot tool worked (import, scrot, ffmpeg, xwd)");
    return say(resolve(args._[1] as string));
  }
  if (cmd === "repair-github-secret") {
    const { repairGithubSecret } = await import("./server/rotate-secrets.ts");
    const { loadConfig } = await import("./server/config.ts");
    repairGithubSecret(loadConfig(), need(args._[1], "GitHub App field"));
    return say("Stored GitHub App field replaced.");
  }
  if (cmd === "rotate-secrets") {
    const { migrateSecrets } = await import("./server/rotate-secrets.ts");
    const { loadConfig } = await import("./server/config.ts");
    const rows = migrateSecrets(loadConfig());
    return say(`Stored credential rotation complete. Updated ${rows} encrypted rows.`);
  }
  if (cmd === "serve") return (await import("./server/main.ts")).serve();
  if (cmd === "mirror") return cmdMirror(args);
  if (cmd === "mirror-video-tracks") {
    const [, timeline, clock, prefix, from, length, width, height, ...sizes] = args._;
    if (!timeline || !clock || !prefix || !from || !length || !width || !height || !Number.isFinite(Number(from))
      || !Number.isFinite(Number(length)) || Number(length) <= 0) throw new Error("Missing mirror recording arguments");
    const tiles = sizes.map((size) => {
      const [id, w, h] = size.split(":");
      if (!id || !viewportsOf(id).some((v) => v.id === id) || !w || !h || !/^\d{2,4}$/.test(w) || !/^\d{2,4}$/.test(h)) throw new Error("Invalid mirror recording size");
      return { id, w: Number(w), h: Number(h) };
    });
    return (await import("./verify/mirror-video.ts")).trackMirrorVideo(timeline, clock, prefix, Number(from), Number(length), Number(width), Number(height), tiles, Number(args.flags["recording-duration"]));
  }
  if (cmd === "clip-plan") {
    const [, work, raw, clock, planFile, duration, width, height, ...windows] = args._;
    const size = [duration, width, height].map(Number);
    if (!work || !raw || !clock || !planFile || !size.every((n) => Number.isFinite(n) && n > 0)) throw new Error("Missing clip arguments");
    const clips = windows.map((w) => {
      const [name, pick, start, length] = w.split(":");
      if (!name || (pick !== "change" && pick !== "off" && pick !== "on") || !start || !length || !Number.isFinite(Number(start)) || !(Number(length) > 0)) throw new Error("Invalid clip window");
      return { name, pick, start: Number(start), length: Number(length) } as const;
    });
    return (await import("./verify/clip-plan.ts")).writeClipPlan({ work, raw, clock, planFile, duration: size[0]!, width: size[1]!, height: size[2]!, clips, whole: args.flags.whole === true });
  }
  if (cmd === "proxy") return cmdProxy(args, false);
  if (cmd === "verify" && args._[1] === "proxy") return cmdProxy(args, true);
  if (cmd === "verify" && args._[1] === "block") return cmdBlock(args);
  if (cmd === "verify" && (args._[1] === "recipe" || args._[1] === "prompt")) return cmdVerifyTool(args);
  if (cmd === "agent") {
    const agent = need(args._[1], `agent (${TESTER_AGENTS.join(", ")})`);
    if (!isTesterAgent(agent)) throw new Error(`unknown agent "${agent}" (${TESTER_AGENTS.join(", ")})`);
    process.exitCode = await runAgent({
      agent,
      model: str(args, "model"),
      effort: str(args, "effort"),
      promptFile: need(str(args, "prompt"), "--prompt"),
      lastFile: need(str(args, "last"), "--last"),
      logFile: need(str(args, "log"), "--log"),
      // Only Grok may run on its own sign-in (~/.grok/auth.json); the others need their key.
      keyFile: agent === "grok" ? str(args, "key-file") : need(str(args, "key-file"), "--key-file"),
    });
    return;
  }
  if (!["init", "uninstall", "status", "recipe", "verify"].includes(cmd)) {
    throw new Error(`unknown command ${cmd}; see gespann help`);
  }
  const root = repoRoot(process.cwd());
  switch (cmd) {
    case "init":
      return cmdInit(root, args);
    case "uninstall":
      for (const a of agentsOf(args)) uninstallHooks(root, adapters[a]);
      return say("removed");
    case "status":
      for (const a of Object.keys(adapters) as Agent[]) say(`hooks ${a}: ${hooksInstalled(root, a) ? "installed" : "not installed"}`);
      return;
    case "recipe":
      return cmdRecipe(root, args);
    case "verify":
      return cmdVerify(root, args);
  }
}
