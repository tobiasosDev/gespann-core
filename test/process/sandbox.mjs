import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseRecipe } from "../../src/verify/recipe.ts";
import { finish } from "../../src/verify/run.ts";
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
/**
 * The real runner's finish on the tester's files: proof judging and the manifest come from src/verify, with the
 * worker's announcement taken from the finish command, as `gespann verify finish` takes it from its environment.
 */
async function realFinish(t, files, dir, recipe, announced, oldRunner) {
  const tmp = mkdtempSync(join(tmpdir(), "gespann-runner-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const [name, bytes] of files) {
    if (!name.startsWith(`${dir}/out/`)) continue;
    const file = join(tmp, "out", name.slice(dir.length + "/out/".length));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  mkdirSync(join(tmp, "work"), { recursive: true });
  writeFileSync(join(tmp, "verify.yml"), recipe);
  const ctx = { root: tmp, recipeFile: join(tmp, "verify.yml"), pr: "7", head: "a".repeat(40), base: b, run: "0123456789ab", work: join(tmp, "work"), out: join(tmp, "out") };
  writeFileSync(join(ctx.work, "state.json"), JSON.stringify({ services: [], alongside: [] }));
  const settled = files.get(`${dir}/work/settled.json`);
  if (settled) writeFileSync(join(ctx.work, "settled.json"), settled);
  let finished;
  if (oldRunner) {
    const cli = spawnSync(process.execPath, [join(oldRunner, "src/bin.ts"), "verify", "finish", "--recipe", ctx.recipeFile,
      "--dir", tmp, "--run", ctx.run, "--head", ctx.head, "--base", b, "--wait", "0"], {
        cwd: oldRunner, encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: tmpdir(), GESPANN_PROOF_MANIFEST: announced ? "1" : "" },
      });
    assert.ok(cli.status === 0 || cli.status === 1, cli.stderr);
    finished = JSON.parse(cli.stdout);
  } else finished = await finish(ctx, parseRecipe(recipe), 0, announced);
  for (const entry of readdirSync(join(tmp, "out"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files.set(`${dir}/out/${relative(join(tmp, "out"), file)}`, readFileSync(file));
  }
  files.set(`${dir}/work/result.json`, readFileSync(join(tmp, "work", "result.json")));
  return finished.outcome;
}

export async function sandbox(t, { outcomes = ["PASS"], hold = [], maxJobs = 1, manifest, oldAdapter = false, runner, recipe } = {}) {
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
    if (method === "GET" && path === "/info") return ok({ kind: "fixture", home: "/home/user", ...(!oldAdapter && { downloads: ["rooted"] }), maxJobs, pollSeconds: 0 });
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
      const root = searchParams.get("root");
      if (root && oldAdapter) return missing;
      const relative = searchParams.get("relative");
      if (root && (!relative || relative.split("/").some(part => !part || part.startsWith(".")))) return missing;
      const value = files.get(root ? `${root}/${relative}` : searchParams.get("path"));
      return value ? ok(value) : missing;
    }
    if (method === "POST" && route === "exec") {
      const command = body.command;
      const result = (stdout = "", exitCode = 0) => ok({ stdout, exitCode, timedOut: false });
      if (oldAdapter && command.startsWith("exec node -e ")) {
        const args = command.match(/ -- '\/home\/user' '([^']+)' '([^']+)' '(\/tmp\/gespann-proof-[0-9a-f]+)' (\d+)$/);
        assert.ok(args, "staging reads under the sandbox home into a temporary file");
        const [, root, relative, snapshot, limit] = args;
        const bytes = files.get(`${root}/${relative}`);
        if (!bytes || bytes.length > Number(limit)) return result("", 1);
        files.set(snapshot, Buffer.from(bytes));
        return result();
      }
      const cleanup = command.match(/^rm -f '(\/tmp\/gespann-proof-[0-9a-f]+)'$/);
      if (cleanup) {
        files.delete(cleanup[1]);
        return result();
      }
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
        // The shell loop lists the directory's own files, not those of its subdirectories.
        return result([...files].filter(([name]) => name.startsWith(`${dir}/`) && !name.slice(dir.length + 1).includes("/")).map(([name, data]) => `${data.length} ${name.split("/").at(-1)}`).join("\n"));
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
        const judged = { outcome, problems: [], verdict: result };
        if (runner) {
          // The real runner judges at finish. The tester only leaves its files and verdict.
          const bytes = [png, Buffer.concat([png, Buffer.from("second")])];
          result.proof = result.checks[0].proof = [...runner.cites];
          if (runner.repair && process === testers[0]) {
            const first = verdict("BLOCKED");
            const settled = { expect: "The cart opens", observed: "Initial check", result: runner.firstFail ? "fail" : "pass" };
            first.checks.unshift(settled);
            if (runner.firstFail) first.verdict = "FAIL";
            files.set(`${out}/verdict.json`, Buffer.from(JSON.stringify(first)));
            return exited();
          }
          for (const [i, path] of runner.cites.entries()) if (!runner.missing?.includes(path)) files.set(`${out}/${path}`, bytes[i]);
          files.set(`${out}/verdict.json`, Buffer.from(JSON.stringify(result)));
          return exited();
        }
        if (manifest) {
          const first = "nested/cart.png";
          const second = "file-0.png";
          result.proof = result.checks[0].proof = [first, second];
          const other = Buffer.concat([png, Buffer.from("second")]);
          const entry = (path, bytes, role) => ({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), role });
          files.set(`${out}/${first}`, png);
          if (manifest !== "missing") files.set(`${out}/${second}`, other);
          judged.proofManifest = { version: 1, entries: [entry(first, png, "proof"), entry(second, other, "proof"), entry("verdict.json", Buffer.from(JSON.stringify(result)), "control")] };
          files.set(`${out}/.gespann-proof.json`, Buffer.from(JSON.stringify(judged.proofManifest)));
        } else if (outcome !== "BLOCKED") files.set(`${out}/cart.png`, png);
        files.set(`${out}/verdict.json`, Buffer.from(JSON.stringify(result)));
        files.set(`${process.work}/result.json`, Buffer.from(JSON.stringify({ outcome, judged })));
        return exited();
      }
      if (repairs.includes(process)) {
        files.set("/home/user/gespann/run-data/data.sh", Buffer.from("echo seeded"));
        files.set("/home/user/gespann/run-data/data.json", Buffer.from('{"states":[]}'));
        return exited();
      }
      if (process.prepare) return exited(JSON.stringify({ ok: true, url: "http://127.0.0.1:4000/", run: process.prepare }));
      if (process.finish && runner && !process.judged) {
        const dir = process.command.match(/ --dir '?([^' ]+)'?/)?.[1];
        if (dir && files.has(`${dir}/out/verdict.json`)) {
          process.judged = true;
          const outcome = await realFinish(t, files, dir, recipe, process.command.includes("GESPANN_PROOF_MANIFEST=1 gespann verify finish"), runner.oldRunner);
          runner.announced ??= [];
          runner.announced.push(process.command.includes("GESPANN_PROOF_MANIFEST=1"));
          // Lost after the runner listed it, before the worker copies it.
          for (const path of runner.lost ?? []) files.delete(`${dir}/out/${path}`);
          return exited(JSON.stringify({ outcome, teardownErrors: [], run: process.finish }), outcome === "FAIL" ? 1 : 0);
        }
      }
      if (process.finish) return exited(JSON.stringify({ outcome: "PASS", teardownErrors: [], run: process.finish }));
      return exited();
    }
    assert.fail(`Unexpected sandbox request ${method} ${path}`);
  });
  return { url, prepares, testers, repairs, kills, removed, boxes };
}
