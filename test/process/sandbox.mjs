import { runnerProtocol } from "./runner-protocol.mjs";
import assert from "node:assert/strict";
import { listen } from "./child.mjs";
import { b } from "./github.mjs";

export const sandboxToken = "local-test-sandbox-token-not-a-credential";
export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaHD4DwADBAHAqetaQwAAAABJRU5ErkJggg==", "base64");
export const expect = "The cart shows its total";
export const summaries = { PASS: "The total is visible", FAIL: "The total is missing", BLOCKED: "The copy has no cart data" };

function verdict(outcome, image = "cart.png") {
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
export async function sandbox(t, { outcomes = ["PASS"], hold = [], maxJobs = 1, relayProbe, modelCall, testerExitCode = 0, finishRun, realRunner = false, image = "cart.png", useProviderLimit = false, failAllocation = false, hostile = false, finishVerdict, setupRecipe = "version: 1" } = {}) {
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
  const url = await listen(t, async (method, { pathname: path, searchParams }, body, headers) => {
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
      const value = files.get(searchParams.get("path"));
      return value ? ok(value) : missing;
    }
    if (method === "POST" && route === "exec") {
      const command = body.command;
      const result = (stdout = "", exitCode = 0) => ok({ stdout, exitCode, timedOut: false });
      execs.push(command);
      if (hostile && command.includes(".gespann-installed")) return result("gespann: installing gespann v0.2.0 in the sandbox\ngespann 0.2.0\n");
      if (hostile && /gespann (verify access-format|--version|version)/.test(command)) return result("1\n");
      if (relayProbe && command.includes("/model/healthz")) return result(...await relayProbe());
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
      if (command.includes("git cat-file -e HEAD:.gespann/verify.yml") || command.includes("test -f .gespann/verify.yml || exit 3")) return result("", 3);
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
        if (!process.released && !kills.includes(pid)) return ok({ state: "running" });
        process.exited = true;
        if (kills.includes(pid) || process.outcome === "crash") return exited("", 1);
        await (process.model ??= modelCall?.(process.command, files.get("/home/user/gespann/env.sh")?.toString() ?? ""));
        const outcome = process.outcome;
        const finished = finishVerdict?.(prepares.at(-1).access, process.outcome);
        const result = finished?.judged.verdict ?? verdict(outcome, image);
        const out = `${process.work.slice(0, -"/work".length)}/out`;
        files.set(`${out}/verdict.json`, Buffer.from(JSON.stringify(result)));
        files.set(`${process.work}/result.json`, cli?.result ?? Buffer.from(JSON.stringify(finished ?? { outcome, judged: { outcome, problems: [], verdict: result } })));
        if (outcome !== "BLOCKED") files.set(`${out}/${image}`, png);
        return exited("", testerExitCode);
      }
      if (repairs.includes(process)) {
        files.set("/home/user/gespann/run-data/data.sh", Buffer.from("echo seeded"));
        files.set("/home/user/gespann/run-data/data.json", Buffer.from('{"states":[]}'));
        return exited();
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
        return exited(JSON.stringify({ outcome: "PASS", teardownErrors: [], ...result, run: process.finish }));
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
  };
}
