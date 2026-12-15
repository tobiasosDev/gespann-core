import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findChromeBinary, runBatch, safeShotName } from "../src/verify/batch.ts";
import { buildContextPacket, DIFF_PATCH_FILE, DIFF_STAT_FILE, hasSpeedClaim } from "../src/verify/context.ts";
import { compactNotes } from "../src/verify/notes.ts";
import { promptFor, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { proofOk } from "../src/verify/run.ts";

test("compactNotes preserves small notes and indexes large NOTES.md files by >90%", () => {
  assert.equal(compactNotes("Small note.", "/p/NOTES.md"), "Small note.");
  assert.equal(compactNotes("x".repeat(5000)), "x".repeat(5000));

  const realNotesPath = new URL("../.gespann/NOTES.md", import.meta.url);
  const raw = readFileSync(realNotesPath, "utf8");
  assert.ok(raw.length > 50_000, "core/.gespann/NOTES.md is large");
  const indexed = compactNotes(raw, "/sandbox/project/NOTES.md");
  assert.ok(indexed.length < raw.length * 0.12, `expected >88% reduction, got ${indexed.length}/${raw.length}`);
  assert.match(indexed, /acceptance-tester/);
  assert.match(indexed, /sed -n 'START,ENDp' \/sandbox\/project\/NOTES\.md/);
  assert.match(indexed, /- CI coverage and acceptance checks \(L\d+-\d+\)/);
});

test("promptFor pre-computes diff, CI files and conditional speed rules", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-ctx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const work = join(dir, "work");
  mkdirSync(repo, { recursive: true });
  mkdirSync(work, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "e2e"), { recursive: true });
  writeFileSync(join(repo, "e2e", "login.spec.ts"), "test('login', () => {});\n");
  writeFileSync(join(repo, "app.ts"), "export const title = 'Old';\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const title = 'New Heading';\n");
  git("commit", "-qam", "change heading");
  const head = git("rev-parse", "HEAD");

  writeFileSync(join(work, "pr.md"), "# Update heading\n\nUpdates page heading to New Heading.\n");
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:4000\n');

  const prompt = promptFor("tester", {
    repo: "acme/app",
    pr: 12,
    head,
    base,
    url: "http://127.0.0.1:4000",
    out: join(dir, "out"),
    work,
    criteria: "",
    recipeFile,
    repoDir: repo,
  });

  assert.ok(existsSync(join(work, DIFF_PATCH_FILE)));
  assert.ok(existsSync(join(work, DIFF_STAT_FILE)));
  assert.match(prompt, /Pre-collected PR context/);
  assert.match(prompt, /Updates page heading to New Heading/);
  assert.match(prompt, /e2e\/login\.spec\.ts/);
  assert.match(prompt, /\+export const title = 'New Heading';/);
  assert.match(prompt, /gespann batch/);
  // No speed claim in PR text or diff -> compact one-liner instead of full measure block.
  assert.doesNotMatch(prompt, /It sends the request 100 times/);

  // With a speed claim in PR text -> full measure rules are included.
  writeFileSync(join(work, "pr.md"), "# Faster invoice list\n\nCuts latency by 60% with query caching.\n");
  const perfPrompt = promptFor("tester", {
    repo: "acme/app",
    pr: 13,
    head,
    base,
    url: "http://127.0.0.1:4000",
    out: join(dir, "out"),
    work,
    criteria: "",
    recipeFile,
    repoDir: repo,
  });
  assert.match(perfPrompt, /It sends the request 100 times/);

  // buildContextPacket directly and speedClaim helper sanity.
  const pkt = buildContextPacket(repo, base, head, work, "+hello");
  assert.equal(pkt.speedClaim, true);
  assert.equal(hasSpeedClaim("Fix typo in footer", "+footer"), false);
  assert.equal(hasSpeedClaim("Reduce latency of search", ""), true);
});

test("safeShotName rejects traversal and non-image names", () => {
  assert.equal(safeShotName("invoices.png"), "invoices.png");
  assert.throws(() => safeShotName("../secret.png"));
  assert.throws(() => safeShotName("sub/shot.png"));
  assert.throws(() => safeShotName("script.sh"));
});

test("testerPrompt keeps batch instructions on web and omits them on iOS", () => {
  const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:3000\n');
  const web = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "", recipe });
  assert.match(web, /gespann batch \/w \/o --url http:\/\/127\.0\.0\.1:3000/);
  const ios = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "ios-simulator://com.acme.app", out: "/o", work: "/w", criteria: "", recipe, platform: "macos" });
  assert.doesNotMatch(ios, /gespann batch/);
});

test("runBatch executes setup + multi-check plan in one browser pass with progress, proof and failure hints", async (t) => {
  const hasBrowser = Boolean(findChromeBinary()) || existsSync(join(process.env.HOME ?? "", "Library/Caches/ms-playwright")) || existsSync(join(process.env.HOME ?? "", ".cache/ms-playwright")) || existsSync("/ms-playwright");
  if (!hasBrowser) {
    t.skip("no local Chrome/Chromium or Playwright browser available for batch integration test");
    return;
  }

  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url === "/login") {
      res.end(`<!doctype html><html><head><title>Login</title></head><body><main>
        <h1>Sign in</h1>
        <form id="f"><label for="em">Email</label><input id="em" name="email"><button type="submit">Log in</button></form>
        <script>document.getElementById('f').addEventListener('submit', e => { e.preventDefault(); location.href = '/invoices?u=' + encodeURIComponent(document.getElementById('em').value); });</script>
      </main></body></html>`);
      return;
    }
    if (url.startsWith("/invoices")) {
      res.end(`<!doctype html><html><head><title>Invoices</title></head><body><main>
        <h1>Invoices</h1>
        <span class="badge open">Open</span>
        <span class="badge paid">Paid</span>
        <div id="total">CHF 4,240.15</div>
        <a href="/detail">View INV-1</a>
      </main></body></html>`);
      return;
    }
    res.end(`<!doctype html><html><head><title>Detail</title></head><body><main><h1>INV-1</h1><p>Status: Open</p><button id="pay" onclick="if(confirm('Pay INV-1?')) document.getElementById('msg').textContent='Paid!';">Pay</button><p id="msg"></p></main></body></html>`);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), "gespann-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work");
  const out = join(dir, "out");

  const report = await runBatch(
    {
      url: baseUrl,
      setup: [
        { action: "goto", url: "/login" },
        { action: "fill", label: "Email", value: "tester@acme.test" },
        { action: "click", text: "Log in" },
        { action: "wait", url: "/invoices" },
      ],
      checks: [
        {
          id: "check-1",
          expect: "Invoice list shows badges and open total",
          focus: true,
          steps: [
            { action: "wait", selector: "#total" },
            { action: "eval", js: "document.getElementById('total')?.textContent" },
          ],
          assert: [
            { visible: "Open" },
            { selector: "#total", equals: "CHF 4,240.15" },
            { noConsoleErrors: true },
            { noHorizontalOverflow: true },
          ],
          shot: "invoices.png",
        },
        {
          id: "check-2",
          expect: "Clicking an invoice opens its detail page",
          focus: true,
          steps: [
            { action: "click", text: "View INV-1" },
            { action: "wait", url: "/detail" },
          ],
          assert: [{ visible: "Status: Open" }],
          shot: "detail.png",
        },
        {
          id: "check-3",
          expect: "Missing element fails cleanly with interactive hints",
          steps: [{ action: "click", selector: "#does-not-exist", timeout: 400 }],
        },
      ],
    },
    { work, out, headless: true },
  );

  assert.equal(report.ok, false);
  assert.equal(report.checks.length, 3);
  assert.equal(report.checks[0]?.result, "pass");
  assert.deepEqual(report.checks[0]?.evals, ["CHF 4,240.15"]);
  assert.equal(report.checks[0]?.shotOk, true);
  assert.ok(proofOk(join(out, "invoices.png")));

  assert.equal(report.checks[1]?.result, "pass");
  assert.equal(report.checks[1]?.shotOk, true);
  assert.ok(proofOk(join(out, "detail.png")));

  assert.equal(report.checks[2]?.result, "fail");
  assert.ok(report.checks[2]?.error);
  assert.ok((report.checks[2]?.elements?.length ?? 0) > 0, "failing check returns interactive element hints");

  const progress = JSON.parse(readFileSync(join(work, "progress.json"), "utf8")) as {
    plannedMs?: number;
    checks: { id: string; result: string; startedMs?: number; endedMs?: number }[];
  };
  assert.ok(typeof progress.plannedMs === "number");
  assert.equal(progress.checks.length, 3);
  assert.equal(progress.checks[0]?.result, "pass");
  assert.equal(progress.checks[1]?.result, "pass");
  assert.equal(progress.checks[2]?.result, "fail");
  assert.ok(typeof progress.checks[0]?.startedMs === "number");
  assert.ok(typeof progress.checks[0]?.endedMs === "number");

  // A follow-up batch call for just check-3 merges with earlier checks in progress.json instead of overwriting them.
  const retry = await runBatch(
    {
      url: baseUrl,
      checks: [
        {
          id: "check-3",
          expect: "Follow-up batch preserves prior checks and captures dialog messages",
          steps: [
            { action: "goto", url: "/detail" },
            { action: "dialog", accept: true },
            { action: "click", selector: "#pay" },
          ],
          assert: [{ visible: "INV-1" }, { contains: "Paid!" }],
        },
      ],
    },
    { work, out, headless: true },
  );
  assert.equal(retry.ok, true);
  assert.deepEqual(retry.checks[0]?.dialogs, [{ type: "confirm", message: "Pay INV-1?", accepted: true }]);
  const mergedProgress = JSON.parse(readFileSync(join(work, "progress.json"), "utf8")) as {
    checks: { id: string; result: string }[];
  };
  assert.deepEqual(
    mergedProgress.checks.map((c) => [c.id, c.result]),
    [
      ["check-1", "pass"],
      ["check-2", "pass"],
      ["check-3", "pass"],
    ],
  );
});
