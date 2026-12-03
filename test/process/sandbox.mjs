import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listen } from "./child.mjs";
import { b } from "./github.mjs";

export const sandboxToken = "local-test-sandbox-token-not-a-credential";
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaHD4DwADBAHAqetaQwAAAABJRU5ErkJggg==", "base64");
export const expect = "The cart shows its total";
export const summaries = { PASS: "The total is visible", FAIL: "The total is missing", BLOCKED: "The copy has no cart data" };

function verdict(outcome) {
  const observed = summaries[outcome];
  const blocked = outcome === "BLOCKED";
  const proof = blocked ? [] : ["cart.png"];
  const check = {
    expect, observed, result: outcome.toLowerCase(), proof,
    ...(blocked && { fix: "Seed the cart in this run", gap: "data" }),
  };
  return { verdict: outcome, summary: observed, checks: [check], proof };
}

// Same script and result protocol as jobs_takeover.rs, over the real remote provider.
// Commands are matched as data. This fake never runs a shell or launches a model.
// `runnerRoot`: the checkout whose real `gespann verify prepare|finish` run for the sandbox's copy, in a local
// mirror of the sandbox's run directories. `testerExits`: each tester's exit code (Codex run directly).
// `loseSummary`: finish of the first test dies as it prints its summary, after the result is judged.
export async function sandbox(t, { outcomes = ["PASS"], hold = [], maxJobs = 1, runnerRoot, testerExits = [], loseSummary = false } = {}) {
  const local = runnerRoot && await realRunner(t, runnerRoot);
  const processes = new Map();
  const boxes = new Map();
  const latestRun = new Map();
  const prepares = [];
  const testers = [];
  const repairs = [];
  const kills = [];
  const removed = [];
  let nextBox = 0;
  const url = await listen(t, async (method, { pathname: path, searchParams }, body, headers) => {
    assert.equal(headers.authorization, `Bearer ${sandboxToken}`);
    const ok = (body = {}) => ({ body });
    const missing = { status: 404, body: {} };
    const exited = (stdout = "", exitCode = 0) => ok({ state: "exited", exitCode, stdout });
    if (method === "GET" && path === "/info") return ok({ kind: "fixture", home: "/home/user", maxJobs, pollSeconds: 0 });
    if (method === "POST" && path === "/sandboxes") {
      const id = `box-${++nextBox}`;
      boxes.set(id, new Map([["/home/user/gespann/project/verify.yml", Buffer.from("version: 1")]]));
      return ok({ id });
    }
    const match = path.match(/^\/sandboxes\/(box-\d+)(?:\/(.*))?$/);
    assert.ok(match, `Unknown sandbox request ${method} ${path}`);
    const [, id, route] = match;
    const files = boxes.get(id);
    if (!files) return missing;
    if (method === "GET" && !route) return ok({ state: "running" });
    if (method === "DELETE" && !route) {
      removed.push(id);
      boxes.delete(id);
      latestRun.delete(id);
      return ok();
    }
    if (method === "POST" && ["running", "stop", "keep-alive", "recording"].includes(route)) return ok();
    if (method === "DELETE" && route === "recording") return ok();
    if (method === "PUT" && route === "file") {
      files.set(body.path, Buffer.from(body.base64, "base64"));
      return ok();
    }
    if (method === "GET" && route === "file") {
      const value = files.get(searchParams.get("path"));
      return value ? ok({ content: value.toString() }) : missing;
    }
    if (method === "GET" && route === "download") {
      const value = files.get(searchParams.get("path"));
      return value ? ok(value) : missing;
    }
    if (method === "POST" && route === "exec") {
      const command = body.command;
      const result = (stdout = "", exitCode = 0) => ok({ stdout, exitCode, timedOut: false });
      if (command.includes("tar -czf /home/user/gespann/project.tgz")) {
        files.set("/home/user/gespann/project.tgz", Buffer.from("fixture recipe archive"));
        return result();
      }
      if (command.includes("gespann verify prompt")) {
        const input = command.match(/([\w./-]+)\.input\.json/)?.[1];
        assert.ok(input && files.has(`${input}.input.json`), "prompt input was uploaded");
        files.set(`${input}.txt`, Buffer.from("fixture prompt"));
        return result();
      }
      if (command.includes("gespann verify recipe")) return result('{"ok":true,"timeout":30,"prompt":null}');
      if (command.includes("curl -s -o /dev/null")) return result("200");
      if (command.includes("git cat-file -e HEAD:.gespann/verify.yml")) return result("", 3);
      if (/^test -[fs] /.test(command)) {
        const exists = [...command.matchAll(/test -[fs] ([^ &'"]+)/g)].every(([, file]) => files.has(file));
        return result("", exists ? 0 : 1);
      }
      if (command.includes("rev-parse")) return result(b + "\n");
      if (command.includes("diff -rq")) return result();
      if (command.includes("2>/dev/null && {") && command.includes("wc -c")) {
        const dir = command.match(/^cd '?([^' ]+)/)?.[1];
        return result([...files].filter(([name]) => name.startsWith(`${dir}/`)).map(([name, data]) => `${data.length} ${name.split("/").at(-1)}`).join("\n"));
      }
      return result();
    }
    if (method === "POST" && route === "processes") {
      const command = body.command;
      const process = { command, id, pid: processes.size + 1, polls: 0, released: true };
      const run = command.match(/ --run '?([0-9a-f]{12})'?(?= |$)/)?.[1];
      if (command.includes("gespann verify prepare")) {
        assert.ok(run, "prepare selects a CLI run ID");
        process.prepare = run;
        latestRun.set(id, run);
        prepares.push(process);
      }
      if (command.includes("gespann verify finish")) {
        process.finish = run ?? latestRun.get(id);
        assert.ok(process.finish, "finish selects a CLI run ID");
      }
      if (command.includes("codex exec") && command.includes("/work/prompt.txt")) {
        const work = command.match(/([\w./-]+)\/prompt\.txt/)?.[1];
        assert.ok(work && files.has(`${work}/prompt.txt`), "tester received a prompt");
        process.work = work;
        process.outcome = outcomes[testers.length];
        assert.ok(process.outcome, "unexpected extra tester");
        process.released = !hold.includes(testers.length);
        testers.push(process);
      }
      if (command.includes("codex exec") && command.includes("/repair-prompt.txt")) repairs.push(process);
      processes.set(process.pid, process);
      return ok({ pid: process.pid });
    }
    if (route?.startsWith("processes/")) {
      const pid = Number(route.split("/")[1]);
      const process = processes.get(pid);
      assert.equal(process?.id, id);
      if (method === "DELETE") {
        kills.push(pid);
        return ok();
      }
      assert.equal(method, "GET");
      process.polls++;
      if (process.work) {
        if (!process.released && !kills.includes(pid)) return ok({ state: "running" });
        if (kills.includes(pid) || process.outcome === "crash") return exited("", 1);
        const outcome = process.outcome;
        const result = verdict(outcome);
        const out = `${process.work.slice(0, -"/work".length)}/out`;
        files.set(`${out}/verdict.json`, Buffer.from(JSON.stringify(result)));
        if (outcome !== "BLOCKED") files.set(`${out}/cart.png`, png);
        if (local) {
          // Codex's JSON log: a turn that ended in an error never completes.
          const exit = testerExits[testers.indexOf(process)] ?? 0;
          const end = exit === 0 ? { type: "turn.completed", usage: {} } : { type: "turn.failed", error: { message: "stream disconnected" } };
          files.set(`${process.work}/codex.jsonl`, Buffer.from(`${JSON.stringify({ type: "turn.started" })}\n${JSON.stringify(end)}\n`));
          return exited("", exit);
        }
        files.set(`${process.work}/result.json`, Buffer.from(JSON.stringify({ outcome, judged: { outcome, problems: [], verdict: result } })));
        return exited();
      }
      if (repairs.includes(process)) {
        files.set("/home/user/gespann/run-data/data.sh", Buffer.from("echo seeded"));
        files.set("/home/user/gespann/run-data/data.json", Buffer.from('{"states":[]}'));
        return exited();
      }
      if (local && (process.prepare || process.finish)) {
        process.ran ??= await local.run(process, files, loseSummary && process.finish === prepares[0]?.prepare && !local.lost++);
        return exited(process.ran.stdout, process.ran.code);
      }
      if (process.prepare) return exited(JSON.stringify({ ok: true, url: "http://127.0.0.1:4000/", run: process.prepare }));
      if (process.finish) {
        const test = testers.find((p) => p.work.endsWith(`/${process.finish}/work`));
        const outcome = test?.outcome ?? "FAIL";
        return exited(JSON.stringify({ outcome, teardownErrors: [], run: process.finish }), outcome === "FAIL" ? 1 : 0);
      }
      return exited();
    }
    assert.fail(`Unexpected sandbox request ${method} ${path}`);
  });
  return { url, prepares, testers, repairs, kills, removed, boxes };
}

const RUNS = "/home/user/gespann/runs/";
const LOSE_SUMMARY = new URL("fixtures/lose-finish-summary.mjs", import.meta.url).pathname;

/** Runs `runner`'s real prepare and finish against a local copy of the sandbox's run directories. */
async function realRunner(t, runner) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-real-runner-"));
  const copy = createServer((_, res) => res.writeHead(204).end()).listen(0, "127.0.0.1");
  await new Promise((resolve) => copy.once("listening", resolve));
  t.after(() => {
    copy.closeAllConnections();
    copy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  await new Promise((resolve, reject) => execFile("git", ["init", "-q"], { cwd: repo }, (e) => (e ? reject(e) : resolve())));
  const recipe = join(dir, "verify.yml");
  writeFileSync(recipe, `version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:${copy.address().port}/\n`);
  const flag = (command, name) => command.match(new RegExp(` --${name} '?([^' ]+)'?`))?.[1];
  return {
    lost: 0,
    async run(process, files, lose) {
      const command = process.command;
      const run = flag(command, "run");
      const sandboxDir = flag(command, "dir") ?? `${RUNS}${run}`;
      assert.ok(sandboxDir.startsWith(RUNS), `run directory ${sandboxDir}`);
      const mirror = join(dir, "runs", sandboxDir.slice(RUNS.length));
      for (const [name, data] of files) {
        if (!name.startsWith(`${sandboxDir}/`)) continue;
        const to = join(mirror, name.slice(sandboxDir.length + 1));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, data);
      }
      const sub = process.prepare ? "prepare" : "finish";
      const args = [...(lose ? ["--import", LOSE_SUMMARY] : []), join(runner, "src/bin.ts"), "verify", sub, "--recipe", recipe,
        "--pr", flag(command, "pr") ?? "7", "--head", flag(command, "head") ?? "h", "--base", flag(command, "base") ?? "b", "--run", run, "--dir", mirror,
        ...(sub === "finish" ? ["--wait", "1"] : [])];
      const result = await new Promise((resolve) => execFile(globalThis.process.execPath, args, { cwd: repo, env: { PATH: globalThis.process.env.PATH, HOME: dir } }, (error, stdout) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout })));
      const copyBack = (from, to) => {
        for (const name of readdirSync(from)) {
          const path = join(from, name);
          if (statSync(path).isDirectory()) copyBack(path, `${to}/${name}`);
          else files.set(`${to}/${name}`, readFileSync(path));
        }
      };
      copyBack(mirror, sandboxDir);
      return result;
    },
  };
}
