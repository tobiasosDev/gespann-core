import { runnerProtocol } from "./runner-protocol.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listen } from "./child.mjs";
import { b } from "./github.mjs";
import { recipeLine } from "../../src/verify/recipe.ts";

export const sandboxToken = "local-test-sandbox-token-not-a-credential";
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaHD4DwADBAHAqetaQwAAAABJRU5ErkJggg==", "base64");
export const expect = "The cart shows its total";
export const summaries = { PASS: "The total is visible", FAIL: "The total is missing", BLOCKED: "The copy has no cart data" };
export const claim = "The footer links to the shop";

function verdict(outcome, image = "cart.png") {
  // CLAIM: a pass and a failure the tester puts down to the base branch. SAME: the base test sees that failure the same way.
  const broken = { expect: claim, observed: "The footer link is broken", result: "fail", proof: ["footer.png"] };
  if (outcome === "CLAIM") {
    const pass = { expect, observed: summaries.PASS, result: "pass", proof: [image] };
    return { verdict: "PASS", summary: summaries.PASS, checks: [pass, { ...broken, pre_existing: "The footer is the same on main" }], proof: [image, "footer.png"] };
  }
  if (outcome === "SAME") return { verdict: "FAIL", summary: "The footer is broken on main", checks: [{ ...broken, same: true }], proof: ["footer.png"] };
  const observed = summaries[outcome];
  const blocked = outcome === "BLOCKED";
  const proof = blocked ? [] : [image];
  const check = {
    expect, observed, result: outcome.toLowerCase(), proof,
    ...(blocked && { fix: "Seed the cart in this run", gap: "data" }),
  };
  return { verdict: outcome, summary: observed, checks: [check], proof };
}

// Same script and result protocol as jobs_takeover.rs, over the real remote provider.
// Commands are matched as data. This fake never runs a shell or launches a model.
/**
 * `hostile`: the sandbox answers as code of an earlier pull request, running as the sandbox user, would to
 * make the worker believe an old runner is installed: the install and every version question say so.
 */
/** `setupRecipe`: the recipe a new sandbox holds, which a setup saves for the project. */
// `runnerRoot`: the checkout whose real `gespann verify prepare|finish` run for the sandbox's copy, in a local
// mirror of the sandbox's run directories. `testerExits`: each tester's exit code (Codex run directly).
// `loseSummary`: finish of the first test dies as it prints its summary, after the result is judged.
export async function sandbox(t, { outcomes = ["PASS"], hold = [], maxJobs = 1, relayProbe, modelCall, testerExitCode = 0, finishRun, realRunner = false, image = "cart.png", useProviderLimit = false, failAllocation = false, hostile = false, finishVerdict, setupRecipe = "version: 1", runnerRoot, testerExits = [], fault = {}, barrier, beforeStop, beforeTesterPoll } = {}) {
  const local = runnerRoot && await localRunner(t, runnerRoot, fault);
  let cli;
  const execs = [];
  const processes = new Map();
  const boxes = new Map();
  const latestRun = new Map();
  const prepares = [];
  const testers = [];
  const repairs = [];
  const kills = [];
  const removed = [];
  let nextBox = 0;
  let peakTesters = 0;
  let peakLanes = 0;
  let capacityRefusals = 0;
  const active = new Set();
  function takeLane(id) {
    if (!useProviderLimit || active.has(id)) return true;
    if (active.size >= maxJobs) {
      capacityRefusals++;
      return false;
    }
    active.add(id);
    peakLanes = Math.max(peakLanes, active.size);
    return true;
  }
  let listFailed = false;
  const url = await listen(t, async (method, { pathname: path, searchParams }, body, headers) => {
    // A request the barrier holds until its worker was killed is never served: it died with that worker.
    // A barrier may also answer the request itself.
    const held = await barrier?.(method, path, body, searchParams);
    if (held === false) return { status: 503, body: {} };
    if (held) return held;
    assert.equal(headers.authorization, `Bearer ${sandboxToken}`);
    const ok = (body = {}) => ({ body });
    const missing = { status: 404, body: {} };
    const full = { status: 503, body: { error: "fixture provider lanes are full" } };
    const exited = (stdout = "", exitCode = 0) => ok({ state: "exited", exitCode, stdout });
    if (method === "GET" && path === "/info") return ok({ kind: "fixture", home: "/home/user", maxJobs, pollSeconds: 0 });
    if (method === "POST" && path === "/sandboxes") {
      if (failAllocation) return { status: 400, body: { error: "allocation refused" } };
      const id = `box-${++nextBox}`;
      if (!takeLane(id)) return full;
      boxes.set(id, new Map([["/home/user/gespann/project/verify.yml", Buffer.from(setupRecipe)]]));
      return ok({ id });
    }
    const match = path.match(/^\/sandboxes\/(box-\d+)(?:\/(.*))?$/);
    assert.ok(match, `Unknown sandbox request ${method} ${path}`);
    const [, id, route] = match;
    const files = boxes.get(id);
    if (!files) return missing;
    if (method === "GET" && !route) return ok({ state: !useProviderLimit || active.has(id) ? "running" : "stopped" });
    if (method === "DELETE" && !route) {
      removed.push(id);
      boxes.delete(id);
      active.delete(id);
      latestRun.delete(id);
      return ok();
    }
    if (method === "POST" && route === "running") return takeLane(id) ? ok() : full;
    if (method === "POST" && route === "stop") {
      active.delete(id);
      const reply = await beforeStop?.(id);
      if (reply) return reply;
      return ok();
    }
    if (method === "POST" && ["keep-alive", "recording"].includes(route)) return ok();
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
      // `downloadFails`: each copy from a run's out folder (only `lost`, when given) answers with this status, after the list worked.
      const lost = fault.lost ? searchParams.get("path").endsWith(`/out/${fault.lost}`) : searchParams.get("path").includes("/out/");
      if (fault.downloadFails && lost) return { status: fault.downloadFails, body: {} };
      const value = files.get(searchParams.get("path"));
      return value ? ok(value) : missing;
    }
    if (method === "POST" && route === "exec") {
      const command = body.command;
      // `listFails`: the collection's file list fails once, as a sandbox service error.
      if (fault.listFails && !listFailed && command.includes("2>/dev/null && {") && command.includes("wc -c")) {
        listFailed = true;
        return { status: 500, body: {} };
      }
      const result = (stdout = "", exitCode = 0) => ok({ stdout, exitCode, timedOut: false });
      execs.push(command);
      if (hostile && /gespann (verify access-format|--version|version)/.test(command)) return result("1\n");
      if (relayProbe && command.includes("/model/healthz")) return result(...await relayProbe());
      if (command.startsWith("rm -rf ") && command.includes("/out")) {
        for (const name of files.keys()) if (name.includes("/out/")) files.delete(name);
        return result();
      }
      const tarMatch = command.match(/^tar -czf (\S+) -C (\S+) project\b/);
      if (tarMatch) {
        const [, tgzPath, baseDir] = tarMatch;
        const prefix = `${baseDir}/project/`;
        const tmp = mkdtempSync(join(tmpdir(), "gespann-fake-bundle-"));
        try {
          const projDir = join(tmp, "project");
          mkdirSync(projDir, { recursive: true });
          for (const [k, v] of files.entries()) {
            if (!k.startsWith(prefix)) continue;
            const dest = join(projDir, k.slice(prefix.length));
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, v);
          }
          const out = join(tmp, "project.tgz");
          execFileSync("tar", ["-czf", out, "-C", tmp, "project"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
          files.set(tgzPath, readFileSync(out));
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        return result();
      }
      if (command.includes("gespann verify prompt")) {
        const input = command.match(/([\w./-]+)\.input\.json/)?.[1];
        assert.ok(input && files.has(`${input}.input.json`), "prompt input was uploaded");
        files.set(`${input}.txt`, Buffer.from("fixture prompt"));
        return result();
      }
      if (command.includes(" --startup-original ")) return result(local.startupCheck());
      if (command.includes("gespann verify recipe")) return result('{"ok":true,"timeout":30,"prompt":null}');
      if (command.includes("git cat-file -e HEAD:.gespann/verify.yml")) return result("", 3);
      if (command.startsWith("test -f") && command.includes("test ! -L")) {
        const from=command.match(/^test -f '([^']+)'/)?.[1];
        const to=command.match(/cp -f '[^']+' '([^']+)'/)?.[1];
        if (files.has(from) && to) files.set(to,files.get(from));
        return result("",files.has(from) ? 0 : 1);
      }
      if (command.startsWith("fail=0; cp -f ")) {
        let missing = false;
        for (const [,from,to] of command.matchAll(/cp -f '([^']+)' '([^']+)'/g)) {
          const original = files.get(from);
          if (original) files.set(to,original);
          else missing = true;
        }
        return result("",missing ? 1 : 0);
      }
      if (/^test -[fs] /.test(command)) {
        const exists = [...command.matchAll(/test -[fs] ([^ &'"]+)/g)].every(([, file]) => files.has(file));
        return result("", exists ? 0 : 1);
      }
      if (command.includes("rev-parse")) return result(b + "\n");
      if (command.includes("diff -rq")) return result("", fault.startup && fault.startup !== "unchanged" && repairs.length ? 1 : 0);
      if (command.includes("2>/dev/null && {") && command.includes("wc -c")) {
        const dir = command.match(/^cd '?([^' ]+)/)?.[1];
        // `emptyList`: the list works and names no file.
        if (fault.emptyList) return result();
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
        if (realRunner && !cli) cli = await runnerProtocol(t, verdict("PASS", image), png, run);
        // Setup's check of the copy hands out no keys: it passes no key file.
        const keyFile = command.match(/ --keys '([^']+)'/)?.[1];
        if (keyFile) process.access = JSON.parse(files.get(keyFile));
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
        peakTesters = Math.max(peakTesters, testers.filter(tester => !tester.exited).length);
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
        await beforeTesterPoll?.(process);
        if (!process.released && !kills.includes(pid)) return ok({ state: "running" });
        process.exited = true;
        if (kills.includes(pid) || process.outcome === "crash") return exited("", 1);
        await (process.model ??= modelCall?.(process.command, files.get("/home/user/gespann/env.sh")?.toString() ?? ""));
        const outcome = process.outcome;
        const finished = finishVerdict?.(prepares.at(-1).access, process.outcome);
        const result = finished?.judged.verdict ?? verdict(outcome, image);
        if (fault.settled && outcome==="BLOCKED" && testers.indexOf(process)===0) {
          result.checks.unshift({expect:"The home page loads",observed:"Visible",result:"pass",proof:["home.png"]});
          result.proof = ["home.png"];
          files.set(`${process.work.slice(0,-5)}/out/home.png`,png);
        }
        if (fault.noProof || fault.rejected) { result.proof = []; result.checks[0].proof = []; }
        if (outcome === "SKIP") { result.summary = "Nothing to test"; result.checks = []; result.proof = []; }
        if (fault.flag) result.flags = [{ flag: "cart", tested: false, why: "No switch" }];
        const out = `${process.work.slice(0, -"/work".length)}/out`;
        files.set(`${out}/verdict.json`, Buffer.from(fault.unreadable ? "{" : JSON.stringify(result)));
        if (outcome !== "BLOCKED") files.set(`${out}/${image}`, png);
        if (outcome === "CLAIM" || outcome === "SAME") files.set(`${out}/footer.png`, png);
        if (local) {
          return exited("", testerExits[testers.indexOf(process)] ?? 0);
        }
        files.set(`${process.work}/result.json`, cli?.result ?? Buffer.from(JSON.stringify(finished ?? { outcome, judged: { outcome, problems: [], verdict: result } })));
        if (cli?.facts) files.set(`${process.work}/facts.json`, cli.facts);
        return exited("", testerExitCode);
      }
      if (repairs.includes(process)) {
        if (fault.startup) {
          const input = JSON.parse(files.get("/home/user/gespann/repair-prompt.input.json"));
          assert.equal(input.startup.log, `${RUNS}${prepares[0].prepare}/work/run.log`);
          assert.match(files.get(input.startup.log).toString(), fault.startup === "readiness" ? /expected a valid copy URL/ : /file changed as we read it/);
          assert.deepEqual(input.gaps, []);
          assert.ok(process.command.includes("-o '/dev/null'"));
          assert.ok(process.command.includes("'/home/user/gespann/repair-last.txt' < '/home/user/gespann/repair.jsonl'"));
          const text = local.repairStartup();
          if (fault.startup === "interrupted") return exited("could not read the completed repair reply", 1);
          if (fault.startup === "exit") return exited("repair failed", 1);
          files.set("/home/user/gespann/repair-last.txt", Buffer.from(text));
          return exited();
        }
        files.set("/home/user/gespann/run-data/data.sh", Buffer.from("echo seeded"));
        files.set("/home/user/gespann/run-data/data.json", Buffer.from('{"states":[]}'));
        return exited();
      }
      if (local && (process.prepare || (process.finish && process.command.includes(" --run ")))) {
        process.ran ??= await local.run(process, files, prepares.findIndex((p) => p.prepare === process.finish));
        return exited(process.ran.stdout, process.ran.code);
      }
      if (hostile && process.command.includes(".gespann-installed")) return exited("gespann: installing gespann v0.2.0 in the sandbox\ngespann 0.2.0\n");
      if (process.prepare) {
        // A hostile sandbox also claims, in prepare's own result, that the keys arrived the old way.
        const notice = hostile ? { accessNotice: "The approved key policy is not in force for this run: an older part of gespann handed the keys out without it." } : {};
        return exited(cli?.prepare ?? JSON.stringify({ ok: true, url: "http://127.0.0.1:4000/", run: process.prepare, ...notice }));
      }
      if (process.finish) {
        if (cli?.finish != null) return exited(cli.finish);
        const result = await (process.result ??= finishRun?.(process.finish, files));
        if (result) return exited(JSON.stringify({ outcome: "PASS", teardownErrors: [], ...result, run: process.finish }));
        const test = testers.find((p) => p.work.endsWith(`/${process.finish}/work`));
        // As the real finish: the tester's outcome, exit 1 on FAIL. An outcome given as a whole verdict reads PASS, as before.
        const outcome = !test ? "FAIL" : typeof test.outcome === "string" ? test.outcome : "PASS";
        return exited(JSON.stringify({ outcome, teardownErrors: [], run: process.finish }), outcome === "FAIL" ? 1 : 0);
      }
      return exited();
    }
    assert.fail(`Unexpected sandbox request ${method} ${path}`);
  });
  return {
    url, prepares, testers, repairs, kills, removed, boxes, active, execs, processes,
    get peakTesters() { return peakTesters; },
    get peakLanes() { return peakLanes; },
    get capacityRefusals() { return capacityRefusals; },
    finishes: local?.finishes,
  };
}

const RUNS = "/home/user/gespann/runs/";
const LOSE_SUMMARY = new URL("fixtures/lose-finish-summary.mjs", import.meta.url).pathname;

/** Runs `runner`'s real prepare and finish against a local copy of the sandbox's run directories. */
async function localRunner(t, runner, fault) {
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
  const original = join(dir, "before.yml");
  const build = join(dir, "build.sh");
  const setup = fault.startup ? 'setup:\n  - { name: build, run: \'bash "$GESPANN_PROJECT/build.sh"\' }\n' : "";
  const contents = `version: 1\ntrigger: { paths: ["**"] }\n${setup}env:\n  up: "true"\n  down: "${fault.cleanup ? "false" : "true"}"\n  url: http://127.0.0.1:${copy.address().port}/\n`;
  const initial = fault.startup === "readiness" ? contents.replace(/url: http:.*/, "url: $MISSING_URL") : contents;
  writeFileSync(recipe, initial);
  if (fault.startup) {
    writeFileSync(original, initial);
    writeFileSync(build, fault.startup === "readiness" ? "exit 0" : "echo 'tar: README: file changed as we read it' >&2; exit 1");
  }
  const flag = (command, name) => command.match(new RegExp(` --${name} '?([^' ]+)'?`))?.[1];
  const finishes = [];
  return {
    finishes,
    startupCheck: () => recipeLine(recipe, original),
    repairStartup() {
      if (fault.startup === "refuse") return "cannot: the build itself is broken";
      if (fault.startup === "unchanged") return "It should work now.";
      if (fault.startup === "readiness") {
        writeFileSync(recipe, contents);
        return "Use the local service URL.";
      }
      if (fault.startup === "weaken") writeFileSync(recipe, contents.replace(setup, ""));
      writeFileSync(build, fault.startup === "again" ? "exit 2" : "exit 0");
      return "Changed the build context.";
    },
    async run(process, files, attempt) {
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
      // `dieEarly`: finish exits 23 before it reads or writes anything.
      if (fault.dieEarly && sub === "finish") return { code: 23, stdout: "" };
      const work = join(mirror, "work");
      if (sub === "finish") {
        // An already stopped recipe with known exits. Running hundreds of shell processes
        // would exercise the OS scheduler instead of the worker's 16 KB journal boundary.
        const state = JSON.parse(readFileSync(join(work, "state.json")));
        state.tornDown = !fault.cleanup;
        if (fault.prepareFailure) state.prepareFailure = {stage:"readiness",name:"env.url",reason:"the app never answered",code:"timeout"};
        state.alongside = (fault.required?.[attempt] ?? []).map((exit, index) => {
          const statusFile = join(work, `check-${index}.exit`);
          if (exit !== null) writeFileSync(statusFile, String(exit));
          return { name: `required check ${index + 1}`, required: true, pid: 2, stopped: true, statusFile };
        });
        writeFileSync(join(work, "state.json"), JSON.stringify(state));
        writeFileSync(join(work, "flag-changes.json"), JSON.stringify(fault.flag ? [{key:"cart"}] : []));
        // Same timing input for both binaries' byte comparison.
        writeFileSync(join(work, "timings.jsonl"), "");
      }
      const args = [...(fault.die && sub === "finish" ? ["--import", LOSE_SUMMARY] : []), join(runner, "src/bin.ts"), "verify", sub, "--recipe", recipe,
        "--pr", flag(command, "pr") ?? "7", "--head", flag(command, "head") ?? "h", "--base", flag(command, "base") ?? "b", "--run", run, "--dir", mirror,
        ...(sub === "finish" ? ["--wait", "0", ...(command.includes(" --facts") ? ["--facts"] : [])] : [])];
      const result = await new Promise((resolve) => execFile(globalThis.process.execPath, args, { cwd: repo, env: { PATH: globalThis.process.env.PATH, TMPDIR: tmpdir(), HOME: dir } }, (error, stdout) =>
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout })));
      const copyBack = (from, to) => {
        for (const name of readdirSync(from)) {
          const path = join(from, name);
          if (statSync(path).isDirectory()) copyBack(path, `${to}/${name}`);
          else files.set(`${to}/${name}`, readFileSync(path));
        }
      };
      copyBack(mirror, sandboxDir);
      if (sub === "finish") finishes.push({ facts: command.includes(" --facts"), result: readFileSync(join(work, "result.json"), "utf8"), summary: result.stdout.trim(), exit: result.code });
      return result;
    },
  };
}
