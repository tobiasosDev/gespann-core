import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BLOCKS_FILE, type HostBlock, ignores, onCopy, plainPath, publishBlocks, readHostBlocks, readUncovered, startBlock, UNCOVERED_TYPE } from "../src/verify/blocks.ts";
import { catalog, kitNames, setHostBlocks } from "../src/verify/kits.ts";
import { setupPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe, type RecipeError } from "../src/verify/recipe.ts";
import { finish, prepare, type RunContext } from "../src/verify/run.ts";
import { accessLines } from "../src/server/comment.ts";
import { loadServerModule } from "../src/server/extension.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();
afterEach(() => {
  setHostBlocks([]);
  delete process.env.GESPANN_BLOCKS;
});

const parcels: HostBlock = {
  name: "parcels",
  about: "Parcel carrier",
  provides: { PARCELS_URL: "$URL/v1", PARCELS_KEY: "stand-in" },
  note: "Parcels ship at once at $PARCELS_URL.",
  options: { webhook: { about: "where status changes go", kind: "url" } },
  program: `export default (ctx) => async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/v1/parcels") {
      const body = await req.json();
      if (body.insured) return ctx.uncovered("parameter insured");
      if (ctx.option("webhook")) await ctx.deliver(ctx.option("webhook"), { headers: {}, body: "shipped" });
      return Response.json({ id: ctx.id("par_") });
    }
    if (path === "/v1/crash") throw new Error("broken");
  };`,
};

const recipe = (uses: string) => `
version: 1
trigger: { paths: ["**"] }
uses:
${uses}
env:
  up: 'echo "$PARCELS_URL $PARCELS_KEY" > "$GESPANN_WORK/up"'
  down: 'true'
  url: $TEST_COPY_URL
`;

const work = () => realpathSync(mkdtempSync(join(tmpdir(), "gespann-blocks-")));

test("a host's blocks join the catalog and recipes; without a host the catalog is gespann's own", () => {
  assert.deepEqual(kitNames(), ["postgres", "redis", "mail", "oauth"]);
  assert.throws(() => parseRecipe(recipe("  - parcels")), (e: RecipeError) => /unknown building block "parcels"; known: postgres, redis, mail, oauth$/.test(e.problems[0] ?? ""));
  assert.deepEqual(setHostBlocks([parcels]), []);
  assert.deepEqual(catalog().at(-1), {
    name: "parcels", about: "Parcel carrier", kind: "fake", provides: ["PARCELS_URL", "PARCELS_KEY"],
    options: [{ name: "webhook", about: "where status changes go" }, { name: "ignore", about: catalog().at(-1)?.options[1]?.about }],
  });
  const u = parseRecipe(recipe("  - parcels: { webhook: $APP_URL/hook }")).uses[0];
  assert.deepEqual([u?.kind, u?.host, u?.provides, u?.options], ["fake", true, ["PARCELS_URL", "PARCELS_KEY"], { webhook: "$APP_URL/hook" }]);
  assert.throws(() => parseRecipe(recipe("  - parcels: { webhook: 'ftp://x' }")), /an http address on the copy/);
  assert.throws(() => parseRecipe(recipe("  - parcels: { constructor: x }")), /unknown option of parcels; known: webhook, ignore/);
  assert.throws(() => parseRecipe(`${recipe("  - parcels")}access:\n  - { name: PARCELS_KEY, about: carrier, paths: ["x"] }`), /PARCELS_KEY is set by a building block and listed in access/);
});

test("an unusable block is left out and named, the others stay", () => {
  const { blocks, problems } = readHostBlocks([parcels, parcels, { ...parcels, name: "Bad" }, { ...parcels, name: "a", provides: { GESPANN_X: "1" } }, { ...parcels, name: "b", note: "two\nlines" }, { ...parcels, name: "c", program: "" }, { ...parcels, name: "redis" }, null], ["redis"]);
  assert.deepEqual(blocks.map((b) => b.name), ["parcels"]);
  assert.equal(problems.length, 7);
  assert.match(problems.join("\n"), /blocks\[1\] parcels: the name is taken\n.*name: lower-case.*\n.*provides\.GESPANN_X.*\n.*note: one line\n.*program.*\nblocks\[6\] redis: the name is taken\nblocks\[7\]: not an object/);
});

test("the server module's blocks reach the catalog and the file for the sandboxes; no blocks remove it", async () => {
  const dir = work();
  const file = join(dir, "mod.mjs");
  writeFileSync(file, `export default () => ({ name: "m", blocks: [${JSON.stringify(parcels)}] });\n`);
  const m = await loadServerModule(file, {});
  assert.ok(kitNames().includes("parcels"));
  publishBlocks(dir, m?.blocks ?? []);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, BLOCKS_FILE), "utf8")), [parcels]);
  publishBlocks(dir, []);
  assert.equal(existsSync(join(dir, BLOCKS_FILE)), false);
});

test("a call the program does not answer fails and is written down, never answered as a success", async () => {
  const dir = work();
  const lines: string[] = [];
  const b = await startBlock({ block: parcels, options: { ignore: "GET /v1/rates/*, POST /v1/other" }, work: dir, env: () => ({}), log: (l) => lines.push(l) });
  try {
    const ok = await fetch(`${b.url}/v1/parcels`, { method: "POST", body: "{}" });
    assert.match(((await ok.json()) as { id: string }).id, /^par_[0-9a-f]{24}$/);
    const partly = await fetch(`${b.url}/v1/parcels`, { method: "POST", body: '{"insured":true}' });
    assert.equal(partly.status, 400);
    assert.equal(((await partly.json()) as { error: { type: string } }).error.type, UNCOVERED_TYPE);
    assert.equal((await fetch(`${b.url}/v1/customers/jane%40example.test?token=abc`)).status, 400);
    assert.equal((await fetch(`${b.url}/v1/crash`)).status, 400);
    assert.equal((await fetch(`${b.url}/v1/rates/eu`)).status, 400, "an ignored call still fails");
    assert.equal((await fetch(`${b.url}/favicon.ico`)).status, 404, "a browser's own request is no gap");
    assert.deepEqual(readUncovered(dir, "parcels"), [
      { method: "POST", path: "/v1/parcels", why: "parameter insured" },
      { method: "GET", path: "/v1/customers/*", why: "GET /v1/customers/* is not in it" },
      { method: "GET", path: "/v1/crash", why: "GET /v1/crash failed inside the stand-in" },
      { method: "GET", path: "/v1/rates/eu", why: "GET /v1/rates/eu is not in it", ignored: true },
    ]);
    assert.doesNotMatch(lines.join("\n"), /jane|abc/, "the log carries no data from the path or query");
  } finally {
    await b.close();
  }
});

test("a webhook reaches the copy with variables read late, and never an address outside", async () => {
  const dir = work();
  const got: string[] = [];
  const app = createServer((req, res) => {
    req.on("data", (d: Buffer) => got.push(`${req.url} ${d}`)).on("end", () => res.end());
  });
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  let vars: Record<string, string> = {};
  const b = await startBlock({ block: parcels, options: { webhook: "$APP_URL/hook" }, work: dir, env: () => vars });
  try {
    vars = { APP_URL: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
    await fetch(`${b.url}/v1/parcels`, { method: "POST", body: "{}" });
    assert.deepEqual(got, ["/hook shipped"]);
    vars = { APP_URL: "https://api.example.com" };
    await fetch(`${b.url}/v1/parcels`, { method: "POST", body: "{}" });
    assert.deepEqual(readUncovered(dir, "parcels"), [{ method: "WEBHOOK", path: "*", why: "the recipe's webhook address is not on the copy" }]);
  } finally {
    await b.close();
    app.close();
  }
  for (const u of ["http://localhost:3000/x", "http://app.localhost/x", "http://127.0.0.1/", "http://[::1]:1/", "http://172.17.0.1/", "http://host.docker.internal/"]) assert.ok(onCopy(u), u);
  for (const u of ["https://api.stripe.com/", "http://localhost.example.com/", "http://127.0.0.1.nip.io/", "http://8.8.8.8/", "file:///etc/passwd", "x"]) assert.equal(onCopy(u), false, u);
});

test("paths in reports keep the shape and lose the data", () => {
  assert.equal(plainPath("/v1/customers/cus_12ab/sources?email=a@b.test"), "/v1/customers/*/sources");
  assert.equal(plainPath("/v1beta/models/gemini-9:generateContent"), "/v1beta/models/*");
  assert.equal(plainPath("/2010-04-01/Accounts/AC1/Messages.json"), "/2010-04-01/Accounts/*/*");
  assert.ok(ignores("POST /v1/usage, get /v1/stats/*", "GET", "/v1/stats/a/b"));
  assert.ok(ignores("* /v1/usage", "PUT", "/v1/usage"));
  assert.equal(ignores("POST /v1/usage", "POST", "/v1/usage/x"), false);
  assert.equal(ignores(undefined, "GET", "/"), false);
});

async function run(calls: (url: string) => Promise<unknown>, uses = "  - parcels", verdict: object = {}) {
  const dir = work();
  writeFileSync(join(dir, "verify.yml"), "");
  // As in a sandbox: the runner and the block's own process read the file the variable names.
  writeFileSync(join(dir, BLOCKS_FILE), JSON.stringify([parcels]));
  process.env.GESPANN_BLOCKS = join(dir, BLOCKS_FILE);
  setHostBlocks([parcels]);
  const c: RunContext = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  const r = parseRecipe(recipe(uses));
  const p = await prepare(c, r);
  assert.ok(p.ok, p.error);
  const [url, key] = readFileSync(join(c.work, "up"), "utf8").trim().split(" ");
  assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.equal(key, "stand-in");
  await calls(url as string);
  writeFileSync(join(c.out, "home.png"), Buffer.from("89504e470d0a1a0a0000000d", "hex"));
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "ok", checks: [{ expect: "e", observed: "o", result: "pass", proof: ["home.png"] }], proof: ["home.png"], ...verdict }));
  const f = await finish(c, r, 0, true);
  assert.deepEqual(f.teardownErrors, []);
  await assert.rejects(fetch(url as string), "the block stops with the run");
  return { f, c };
}

test("a run against a covered stand-in passes, and the report says a stand-in ran", async () => {
  const { f, c } = await run((url) => fetch(`${url}/parcels`, { method: "POST", body: "{}" }));
  assert.equal(f.outcome, "PASS");
  assert.deepEqual(f.judged.access, [{ name: "parcels", about: "Parcel carrier", real: false, block: true, why: "a building block of gespann stands in for it" }]);
  assert.match(readFileSync(join(c.work, "kits.md"), "utf8"), /parcels \(Parcel carrier\): Parcels ship at once at http:\/\/127/);
  assert.match(readFileSync(join(c.work, "kit-parcels.log"), "utf8"), /POST \/v1\/parcels 200/);
  const comment = accessLines(f.judged.access ?? []).join("\n");
  assert.equal(comment.trim(), "**Tested against a fake:** Parcel carrier. What the app does with this service was tested, not the real one.");
  assert.doesNotMatch(accessLines(f.judged.access ?? [], true).join("\n"), /fork/, "a block is no fake because of the fork");
});

test("an uncovered call turns the tester's PASS into BLOCKED, also when the app hid the error", async () => {
  const { f, c } = await run(async (url) => {
    await fetch(`${url}/refunds`, { method: "POST" });
    await fetch(`${url}/refunds`, { method: "POST" });
  });
  assert.equal(f.outcome, "BLOCKED");
  assert.equal(f.judged.verdict?.verdict, "BLOCKED");
  const gap = f.judged.verdict?.checks.at(-1);
  assert.equal(gap?.result, "blocked");
  assert.match(gap?.observed ?? "", /`parcels` stood in for it and does not cover: POST \/v1\/refunds \(.*\), 2 times\. This is a gap of the test copy/);
  assert.match(gap?.fix ?? "", /cover these calls/);
  const facts = JSON.parse(readFileSync(join(c.work, "facts.json"), "utf8")) as { kind: string };
  assert.equal(facts.kind, "BLOCKED", "the worker counts the same");
});

test("a real failure stays FAIL next to a gap, and an ignored call blocks nothing", async () => {
  const failed = await run((url) => fetch(`${url}/refunds`), undefined, { verdict: "FAIL", checks: [{ expect: "e", observed: "broken", result: "fail" }] });
  assert.equal(failed.f.outcome, "FAIL");
  const ignored = await run((url) => fetch(`${url}/refunds`), "  - parcels: { ignore: GET /v1/refunds }");
  assert.equal(ignored.f.outcome, "PASS");
});

test("setup sees the host's blocks; the tester learns what an uncovered call means", () => {
  setHostBlocks([parcels]);
  assert.match(setupPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", criteria: "", kits: { parcels: "use" } }), /- parcels: Parcel carrier; sets PARCELS_URL, PARCELS_KEY[\s\S]*use them: parcels\./);
  const t = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://127.0.0.1:3000/", out: "/o", work: "/w", criteria: "", recipe: parseRecipe(recipe("  - parcels")) });
  assert.match(t, /Parcel carrier: stand-ins with invented answers, never the real service\..*gespann_uncovered_call.*\/w\/misses\/<block>\.jsonl.*An uncovered call is never a failed check/);
});
