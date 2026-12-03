import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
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
 * The real runner's `gespann verify finish`, as a separate process, on the tester's files: proof judging and the
 * manifest come from the CLI at `runnerRoot` (this checkout, or the previous release's for the all-old control).
 * The only argument taken from the worker's command is the one it controls: `--proof-manifest=1`.
 */
async function realFinish(t, files, dir, recipe, command, runnerRoot) {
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
  // The CLI runs in the project's checkout.
  execFileSync("git", ["init", "--quiet"], { cwd: tmp });
  const asked = command.slice(command.indexOf("gespann verify finish")).split(/\s+/).includes("--proof-manifest=1");
  const args = [join(runnerRoot, "src/bin.ts"), "verify", "finish", "--recipe", join(tmp, "verify.yml"), "--pr", "7", "--head", "a".repeat(40), "--base", b, "--run", "0123456789ab", "--dir", tmp, "--wait", "0", ...(asked ? ["--proof-manifest=1"] : [])];
  const { stdout } = await new Promise((resolve, reject) => execFile(process.execPath, args, { cwd: tmp, env: { PATH: process.env.PATH, HOME: tmp } }, (error, stdout, stderr) => {
    // finish exits 1 for FAIL and for teardown errors; its answer is the last line either way.
    if (error && !stdout.trim()) reject(new Error(`gespann verify finish: ${stderr}`));
    else resolve({ stdout });
  }));
  for (const entry of readdirSync(join(tmp, "out"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    files.set(`${dir}/out/${relative(join(tmp, "out"), file)}`, readFileSync(file));
  }
  files.set(`${dir}/work/result.json`, readFileSync(join(tmp, "work", "result.json")));
  return { outcome: JSON.parse(stdout.trim().split("\n").at(-1)).outcome, asked };
}

export async function sandbox(t, { outcomes = ["PASS"], hold = [], maxJobs = 1, manifest, oldAdapter = false, runner, recipe, runnerRoot = fileURLToPath(new URL("../../", import.meta.url)) } = {}) {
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
      if (command.includes("magick ") && command.includes("gray:-")) {
        // The previous worker's thumbnails (thumb_command): with `thumbs`, every screenshot looks alike.
        const names = [...command.matchAll(/printf '%s ' '([^']+)'/g)].map(([, name]) => name);
        const gray = Buffer.alloc(24 * 24, 128).toString("base64");
        return result(runner?.thumbs ? names.map((name) => `${name} ${gray}`).join("\n") + "\n" : "");
      }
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
          // Distinct bytes per citation; a non-image citation is a text file.
          const bytes = (path, i) => (/\.(png|jpe?g|gif|webp)$/i.test(path) ? Buffer.concat([png, Buffer.from(i ? `shot ${i}` : "")]) : Buffer.from(`trace ${i}\n`));
          result.proof = result.checks[0].proof = [...runner.cites];
          runner.bytes = new Map(runner.cites.map((path, i) => [path, bytes(path, i)]));
          for (const path of runner.cites) if (!runner.missing?.includes(path)) files.set(`${out}/${path}`, runner.bytes.get(path));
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
      if (process.finish && runner) {
        const dir = process.command.match(/ --dir '?([^' ]+)'?/)?.[1];
        // One real finish per process; polls while it runs see it running, as a slow CLI would look.
        if (!process.finishing && dir && files.has(`${dir}/out/verdict.json`)) {
          process.finishing = realFinish(t, files, dir, recipe, process.command, runnerRoot).then(({ outcome, asked }) => {
            runner.announced ??= [];
            runner.announced.push(asked);
            // Lost after the runner listed it, before the worker copies it.
            for (const path of runner.lost ?? []) files.delete(`${dir}/out/${path}`);
            process.answer = JSON.stringify({ outcome, teardownErrors: [], run: process.finish });
          }, (error) => {
            process.failed = error;
          });
        }
        if (process.failed) throw process.failed;
        if (process.finishing && !process.answer) {
          await Promise.race([process.finishing, new Promise((resolve) => setTimeout(resolve, 200))]);
          if (!process.answer) return ok({ state: "running" });
        }
        if (process.answer) return exited(process.answer);
      }
      if (process.finish) return exited(JSON.stringify({ outcome: "PASS", teardownErrors: [], run: process.finish }));
      return exited();
    }
    assert.fail(`Unexpected sandbox request ${method} ${path}`);
  });
  return { url, prepares, testers, repairs, kills, removed, boxes };
}
