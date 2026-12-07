import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { accessLines } from "../src/server/comment.ts";
import { setupPrompt } from "../src/verify/prompt.ts";
import { callKey, PLACEHOLDER, startProxy, type ProxyConfig } from "../src/verify/proxy.ts";
import { parseRecipe, RecipeError } from "../src/verify/recipe.ts";
import { finish, prepare, type RunContext } from "../src/verify/run.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

const KEY = "sk-test-proxy-key-0123456789";

/** A stand-in for the provider: answers every call with what it got, and counts the calls. */
async function provider() {
  const calls: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      calls.push({ path: req.url ?? "", headers: req.headers, body });
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "s=1" });
      res.end(JSON.stringify({ answer: `call ${calls.length}`, path: req.url }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

/**
 * The provider in a process of its own: prepare runs the recipe's commands synchronously, so a provider
 * inside the test process could not answer them. Calls land in `calls.jsonl`.
 */
async function providerProcess() {
  const d = dir();
  const log = join(d, "calls.jsonl");
  const script = `
    const http = require("node:http"); const fs = require("node:fs");
    let n = 0;
    const s = http.createServer((req, res) => { const c = []; req.on("data", (x) => c.push(x)); req.on("end", () => {
      n++; fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ path: req.url, headers: req.headers }) + "\\n");
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ answer: "call " + n, path: req.url }));
    }); });
    s.listen(0, "127.0.0.1", () => process.stdout.write(s.address().port + "\\n"));`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<string>((ok) => child.stdout.once("data", (b: Buffer) => ok(b.toString().trim())));
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { path: string; headers: IncomingHttpHeaders }) : []);
  return { url: `http://127.0.0.1:${port}`, calls, close: async () => void child.kill() };
}

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "gespann-proxy-")));

function config(upstream: string, d: string, over: Partial<ProxyConfig> = {}): ProxyConfig {
  return { name: "Anthropic", upstream, auth: "x-api-key", live: "miss", budget: 10, ignore: [], read: [join(d, "rec")], write: join(d, "rec"), misses: join(d, "misses"), stats: join(d, "stats.json"), events: join(d, "events.jsonl"), ...over };
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-api-key": PLACEHOLDER, ...headers }, body: JSON.stringify(body) });

function events(d: string) {
  return readFileSync(join(d, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

async function serve(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("recipe: a proxy is a preset or a mapping, checked like every other field", () => {
  const base = (access: string) => `version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "http://127.0.0.1:1/" }\naccess:\n${access}`;
  const r = parseRecipe(base(`  - { name: ANTHROPIC_API_KEY, about: Anthropic, paths: ["lib/ai/**"], proxy: anthropic }\n`));
  assert.deepEqual(r.access[0]?.proxy, { upstream: "https://api.anthropic.com", url: "ANTHROPIC_BASE_URL", auth: "x-api-key", live: "miss", budget: 50, ignore: [] });
  const m = parseRecipe(base(`  - name: OPENAI_API_KEY\n    about: OpenAI\n    paths: ["lib/**"]\n    proxy: { preset: openai, url: AI_URL, recordings: .gespann/recordings/openai, ready: check-provider, budget: 5, live: never, ignore: [user] }\n`));
  assert.deepEqual(m.access[0]?.proxy, { upstream: "https://api.openai.com/v1", url: "AI_URL", auth: "bearer", recordings: ".gespann/recordings/openai", ready: "check-provider", live: "never", budget: 5, ignore: ["user"] });
  const problems = (access: string) => {
    try {
      parseRecipe(base(access));
      return "";
    } catch (err) {
      return (err as RecipeError).problems.join("\n");
    }
  };
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: nope }\n"), /unknown preset "nope"; known: anthropic/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: { url: X_URL, auth: bearer } }\n"), /proxy\.upstream: required/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: { upstream: api.x.test, url: X_URL, auth: bearer } }\n"), /proxy\.upstream: an http\(s\):\/\/ address/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: { preset: openai, live: always } }\n"), /proxy\.live: miss or never/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: { preset: openai, recordings: /tmp/x } }\n"), /recordings: a repo-relative directory/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: anthropic }\n  - { name: Y_KEY, about: Y, paths: [b], proxy: anthropic }\n"), /proxy url "ANTHROPIC_BASE_URL" is used by two services/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: }\n"), /proxy: empty/);
  assert.match(problems("  - { name: X_KEY, about: X, paths: [a], proxy: { preset: openai, url: X_KEY } }\n"), /proxy url "X_KEY" is also the name of a key/);
});

test("a call without a recording goes to the provider with the key, is recorded without it, and replays next time", async () => {
  const p = await provider();
  const d = dir();
  try {
    const first = await startProxy(config(p.url, d), KEY);
    const res = await post(`${first.url}/v1/messages`, { model: "m", messages: ["hi"] }, { authorization: "Bearer from-the-app" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { answer: "call 1", path: "/v1/messages" });
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(p.calls.length, 1);
    assert.equal(p.calls[0]?.headers["x-api-key"], KEY, "the proxy puts the key in");
    assert.equal(p.calls[0]?.headers.authorization, undefined, "the app's own credentials never reach the provider");
    await first.close();
    const files = readdirSync(join(d, "rec"));
    assert.equal(files.length, 1);
    assert.equal(readFileSync(join(d, "rec", files[0] as string), "utf8").includes(KEY), false, "no recording holds the key");
    assert.deepEqual(first.stats, { replayed: 0, live: 1, missed: 0, overBudget: 0 });

    // Another run, without a key: the same call (keys in another order) replays, the provider sees nothing.
    const second = await startProxy(config(p.url, d, { live: "none" }), "");
    const again = await post(`${second.url}/v1/messages`, { messages: ["hi"], model: "m" });
    assert.deepEqual(await again.json(), { answer: "call 1", path: "/v1/messages" });
    assert.equal(p.calls.length, 1);
    // A new call misses: 400, so no SDK retries it, and its request is left for the tester.
    const miss = await post(`${second.url}/v1/messages`, { model: "m", messages: ["other"] });
    assert.equal(miss.status, 400);
    assert.equal(((await miss.json()) as { error: { type: string } }).error.type, "gespann_replay_miss");
    assert.equal(readdirSync(join(d, "misses")).length, 1);
    assert.deepEqual(second.stats, { replayed: 1, live: 0, missed: 1, overBudget: 0 });
    assert.deepEqual(JSON.parse(readFileSync(join(d, "stats.json"), "utf8")), second.stats);
    await second.close();
  } finally {
    await p.close();
  }
});

test("proxy evidence excludes encoded request credentials while preserving normal responses", async (t) => {
  const d = dir();
  const key = "synthetic-provider-fixture";
  const encoded = Buffer.from(key).toString("base64url");
  const url = await serve(t, (req, res) => res.end(req.url === "/ordinary" ? "healthy" : encoded));
  const proxy = await startProxy(config(url, d), key);
  t.after(proxy.close);
  assert.equal(await (await fetch(proxy.url + "/echo")).text(), encoded);
  assert.deepEqual(readdirSync(join(d, "rec")), []);
  assert.equal(await (await fetch(proxy.url + "/ordinary")).text(), "healthy");
  assert.equal(readdirSync(join(d, "rec")).length, 1);

  const offline = await startProxy(config(url, d, { live: "none" }), key);
  t.after(offline.close);
  assert.equal((await fetch(offline.url + "/" + encoded)).status, 400);
  const misses = join(d, "misses");
  const diagnostic = readFileSync(join(misses, readdirSync(misses)[0]!), "utf8");
  assert.ok(!diagnostic.includes(encoded));
  assert.ok(!JSON.stringify(events(d)).includes(encoded));
});

test("the proxy replays reordered queries in sequence and keeps response variants separate", async (t) => {
  const p = await provider();
  t.after(p.close);
  const d = dir();
  const cfg = config(p.url, d);
  const capture = await startProxy({ ...cfg, live: "all" }, KEY);
  t.after(capture.close);
  const url = "/messages?z=2&a=1";
  const version = { "anthropic-version": "2023-06-01", accept: "application/json" };
  for (let i = 0; i < 2; i++) await (await post(capture.url + url, {}, version)).text();
  await (await post(capture.url + url, {}, { ...version, accept: "text/plain" })).text();

  const replay = await startProxy({ ...cfg, live: "none" }, "");
  t.after(replay.close);
  const reordered = replay.url + "/messages?a=1&z=2";
  for (const n of [1, 2, 2]) {
    const r = await post(reordered, {}, { ...version, authorization: "Bearer another-placeholder" });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as { answer: string }).answer, `call ${n}`);
  }
  const variant = await post(reordered, {}, { ...version, accept: "text/plain" });
  assert.equal(((await variant.json()) as { answer: string }).answer, "call 3");
  const miss = await post(reordered, {}, { ...version, "anthropic-version": "2026-10-21" });
  assert.equal(miss.status, 400);
  await miss.text();
});

test("legacy corpus entries still replay with reordered queries and modern headers", async (t) => {
  const d = dir();
  const cfg = config("http://127.0.0.1:1", d, { live: "none" });
  const corpus = join(d, "rec");
  mkdirSync(corpus);
  // The old format has no request headers or body hash. These answers are ordered as recorded.
  writeFileSync(join(corpus, "legacy.json"), JSON.stringify({
    request: { method: "GET", path: "/events?z=2&a=1", body: "" },
    responses: ["one", "two"].map((text) => ({
      status: 200, headers: { "content-type": "text/event-stream" }, text: `data: ${text}\n\n`,
    })),
  }));
  const proxy = await startProxy(cfg, "");
  t.after(proxy.close);
  for (const [accept, text] of [["text/event-stream", "one"], ["*/*", "two"]]) {
    const r = await fetch(proxy.url + "/events?a=1&z=2", { headers: { accept: accept as string } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("transfer-encoding"), "chunked");
    assert.equal(await r.text(), `data: ${text}\n\n`);
  }
});

test("responses with untracked Vary dimensions or Vary: * cannot replay", async (t) => {
  const url = await serve(t, (req, res) => {
    res.setHeader("Vary", req.url === "/wild" ? "*" : "Accept, X-Region");
    res.end(String(req.headers["x-region"]));
  });
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const capture = await startProxy(config(url, d), KEY);
  try {
    for (const path of ["/region", "/wild"]) {
      for (const region of ["east", "west"]) {
        assert.equal(await (await fetch(capture.url + path, { headers: { "x-region": region } })).text(), region);
      }
    }
    assert.deepEqual(readdirSync(join(d, "rec")), []);
  } finally {
    await capture.close();
  }
});

test("replay matches the same request variant and keeps unsafe requests live", async (t) => {
  type RequestPair = {
    name: string;
    first: [string, RequestInit?];
    second: [string, RequestInit?];
    replayed: number;
    recorded: number;
    vary?: string;
  };
  const cases: RequestPair[] = [
    {
      name: "same query parameters in a different order",
      first: ["/?z=2&a=1"], second: ["/?a=1&z=2"], replayed: 1, recorded: 1,
    },
    {
      name: "different byte range, range first",
      first: ["/", { headers: { range: "bytes=0-0" } }], second: ["/"], replayed: 0, recorded: 1,
    },
    {
      name: "different byte range, full first",
      first: ["/"], second: ["/", { headers: { range: "bytes=0-0" } }], replayed: 0, recorded: 1,
    },
    ...["if-range", "if-match", "if-none-match", "if-modified-since", "if-unmodified-since"].map((header): RequestPair => ({
      name: `different ${header} condition`,
      first: ["/", { headers: { [header]: "condition" } }], second: ["/"], replayed: 0, recorded: 1,
    })),
    {
      name: "different query lookup",
      first: ["/?key=lookup-east"], second: ["/?key=lookup-west"], replayed: 0, recorded: 0,
    },
    {
      name: "different form lookup",
      first: ["/", { method: "POST", body: new URLSearchParams({ token: "lookup-east" }) }],
      second: ["/", { method: "POST", body: new URLSearchParams({ token: "lookup-west" }) }],
      replayed: 0, recorded: 0,
    },
    {
      name: "different JSON lookup",
      first: ["/", { method: "POST", body: '{"api_key":"lookup-east"}' }],
      second: ["/", { method: "POST", body: '{"api_key":"lookup-west"}' }],
      replayed: 0, recorded: 0,
    },
    {
      name: "same JSON request with an explicitly ignored credential field",
      first: ["/", { method: "POST", body: '{"metadata":{"api_key":"lookup-east"}}' }],
      second: ["/", { method: "POST", body: '{"metadata":{"api_key":"lookup-west"}}' }],
      replayed: 1, recorded: 1,
    },
    {
      name: "different query values when a known key is redacted",
      first: [`/?lookup=${KEY}`], second: ["/?lookup=%5Bkey%5D"], replayed: 0, recorded: 1,
    },
    {
      name: "same upstream encoding despite different client headers",
      first: ["/", { headers: { "accept-encoding": "gzip" } }], second: ["/", { headers: { "accept-encoding": "br" } }],
      replayed: 1, recorded: 1, vary: "Accept-Encoding",
    },
  ];
  for (const { name, first, second, replayed, recorded, vary = "Accept" } of cases) {
    await t.test(name, async (t) => {
      let calls = 0;
      const upstream = await serve(t, (req, res) => {
        req.resume();
        res.setHeader("Vary", vary);
        res.setHeader("x-upstream-encoding", String(req.headers["accept-encoding"]));
        if (req.headers.range) res.writeHead(206, { "content-range": "bytes 0-0/3" });
        else if (Object.keys(req.headers).some((name) => name.startsWith("if-"))) res.statusCode = 304;
        res.end(String(++calls));
      });
      const d = dir();
      const cfg = config(upstream, d, { ignore: ["metadata.api_key"] });
      const proxy = await startProxy(cfg, KEY);
      const actual: [number, string][] = [];
      try {
        for (const [path, init] of [first, second]) {
          const r = await fetch(proxy.url + path, init);
          if (vary === "Accept-Encoding") assert.equal(r.headers.get("x-upstream-encoding"), "identity");
          actual.push([r.status, await r.text()]);
        }
        const expected = [first, second].map(([, init], i) => {
          const headers = new Headers(init?.headers);
          if (headers.has("range")) return [206, String(i + 1)];
          if ([...headers.keys()].some((name) => name.startsWith("if-"))) return [304, ""];
          return [200, String(replayed ? 1 : i + 1)];
        });
        assert.deepEqual(actual, expected);
        assert.equal(proxy.stats.replayed, replayed);
        const files = readdirSync(join(d, "rec"));
        assert.equal(files.length, recorded);
        for (const file of files) assert.doesNotMatch(readFileSync(join(d, "rec", file), "utf8"), /lookup-east|lookup-west|sk-test-proxy-key/);
        assert.doesNotMatch(readFileSync(join(d, "events.jsonl"), "utf8"), /lookup-east|lookup-west|sk-test-proxy-key/);
      } finally {
        await proxy.close();
        rmSync(d, { recursive: true, force: true });
      }
    });
  }
});

test("the released corpus replays, including responses that vary on the fixed upstream encoding", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const corpus = new URL("../.gespann/quote-recordings/", import.meta.url);
  const copy = join(d, "identity");
  mkdirSync(copy);
  const fixtures = readdirSync(corpus).filter((file) => file.endsWith(".json"));
  assert.ok(fixtures.length);
  for (const file of fixtures) {
    const recording = JSON.parse(readFileSync(new URL(file, corpus), "utf8"));
    for (const answer of recording.responses) answer.headers.Vary = "aCcEpT-EnCoDiNg";
    writeFileSync(join(copy, file), JSON.stringify(recording));
  }
  for (const source of [realpathSync(corpus), copy]) {
    const proxy = await startProxy(config("http://127.0.0.1:1", d, { live: "none", read: [source] }), "");
    try {
      for (const file of fixtures) {
        const { request, responses } = JSON.parse(readFileSync(new URL(file, corpus), "utf8"));
        for (const answer of responses) {
          const r = await fetch(proxy.url + request.path, {
            method: request.method,
            headers: { "accept-encoding": "gzip" },
            ...(request.body ? { body: request.body } : {}),
          });
          assert.equal(r.status, answer.status);
          assert.equal(await r.text(), answer.text);
        }
        if (request.method === "GET") {
          const partial = await fetch(proxy.url + request.path, { headers: { range: "bytes=0-0" } });
          assert.equal(partial.status, 400);
          assert.match(await partial.text(), /gespann_replay_miss/);
        }
      }
    } finally {
      await proxy.close();
    }
  }
});

test("old cassettes with auth failures, partial answers or unknown Vary dimensions cannot replay", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const corpus = join(d, "rec");
  mkdirSync(corpus);
  const entries = [
    { status: 401, headers: {} },
    { status: 403, headers: {} },
    { status: 407, headers: {} },
    { status: 200, headers: { Vary: "X-Region" } },
    { status: 200, headers: { Vary: "Accept" } },
    { status: 200, headers: { vary: "*" } },
    { status: 200, headers: { vary: "Accept-Encoding, X-Region" } },
    { status: 206, headers: {} },
    { status: 304, headers: {} },
    { status: 412, headers: {} },
    { status: 416, headers: {} },
    { status: 200, headers: { "Content-Range": "bytes 0-0/3" } },
    { status: 200, headers: { "Content-Type": "multipart/byteranges; boundary=example" } },
  ];
  for (const [i, answer] of entries.entries()) {
    writeFileSync(join(corpus, `${i}.json`), JSON.stringify({
      request: { method: "GET", path: `/${i}`, body: "" },
      responses: [{ ...answer, text: "do not replay" }],
    }));
  }
  const proxy = await startProxy(config("http://127.0.0.1:1", d, { live: "none" }), "");
  try {
    for (const [i, answer] of entries.entries()) {
      const r = await fetch(proxy.url + "/" + i, { headers: { "x-region": "west" } });
      assert.equal(r.status, 400, JSON.stringify(answer));
      assert.match(await r.text(), /gespann_replay_miss/);
    }
    assert.equal(proxy.stats.replayed, 0);
  } finally {
    await proxy.close();
  }
});

test("released filenames retain exact replay when request metadata cannot distinguish the variant", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const corpus = join(d, "rec");
  mkdirSync(corpus);
  const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const raw = Buffer.from([0x80]);
  const entries = [
    { method: "POST", path: "/binary", body: raw, payload: digest(raw), answer: "binary" },
    { method: "POST", path: "/lookup", body: '{"api_key":"lookup-east"}', payload: '{"api_key":"lookup-east"}', answer: "east" },
    { method: "GET", path: "/search?b=2&a=1", body: "", payload: digest(""), answer: "first" },
    { method: "GET", path: "/search?a=1&b=2", body: "", payload: digest(""), answer: "second" },
  ];
  for (const { method, path, body, payload, answer } of entries) {
    const filename = digest(`${method} ${path}\n${payload}`).slice(0, 32) + ".json";
    writeFileSync(join(corpus, filename), JSON.stringify({
      request: { method, path, body: body.toString().replace("lookup-east", "[key]") },
      responses: [{ status: 200, headers: {}, text: answer }],
    }));
  }
  const proxy = await startProxy(config("http://127.0.0.1:1", d, { live: "none" }), "");
  t.after(proxy.close);
  for (const { method, path, body, answer } of entries) {
    const r = await fetch(proxy.url + path, { method, ...(body ? { body: typeof body === "string" ? body : new Uint8Array(body) } : {}) });
    assert.equal(r.status, 200);
    assert.equal(await r.text(), answer);
  }
  for (const [path, body] of [["/binary", raw.toString()], ["/lookup", '{"api_key":"lookup-west"}'], ["/lookup", "{}"]]) {
    const r = await fetch(proxy.url + path, { method: "POST", body });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /gespann_replay_miss/);
  }
});

test("header-aware cassettes captured before safe matching cannot replay", async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const corpus = join(d, "rec");
  mkdirSync(corpus);
  writeFileSync(join(corpus, "old-preview.json"), JSON.stringify({
    request: { method: "GET", path: "/", body: "", headers: { accept: "*/*", "accept-language": "*" } },
    responses: [{ status: 200, headers: {}, text: "ambiguous variant" }],
    varyChecked: true,
  }));
  const proxy = await startProxy(config("http://127.0.0.1:1", d, { live: "none" }), "");
  t.after(proxy.close);
  const r = await fetch(proxy.url, { headers: { accept: "*/*", "accept-language": "*" } });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /gespann_replay_miss/);
});

test("a declared Vary header that is tracked replays only for its recorded value", async (t) => {
  const url = await serve(t, (req, res) => {
    res.setHeader("Vary", "aCcEpT-LaNgUaGe");
    res.end(String(req.headers["accept-language"]));
  });
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const capture = await startProxy(config(url, d), KEY);
  try {
    for (const language of ["en", "fr", "en"]) {
      assert.equal(await (await fetch(capture.url, { headers: { "accept-language": language } })).text(), language);
    }
    assert.equal(capture.stats.live, 2);
    assert.equal(capture.stats.replayed, 1);
  } finally {
    await capture.close();
  }
});

test("a replay miss identifies the closest variant without storing credentials in either diagnostic", async (t) => {
  const p = await provider();
  t.after(p.close);
  const d = dir();
  const cfg = config(p.url, d, { auth: "x-service-key" });
  const capture = await startProxy(cfg, KEY);
  t.after(capture.close);
  await (await post(capture.url + "/messages?a=1", { model: "test" }, { "anthropic-version": "old" })).text();

  const replay = await startProxy({ ...cfg, live: "none" }, "");
  t.after(replay.close);
  const credential = "private-customer-credential";
  const r = await post(replay.url + `/messages?a=2&api_key=${credential}`, { model: "test", api_key: credential }, {
    "anthropic-version": "new", "x-service-key": credential,
  });
  assert.equal(r.status, 400);
  await r.text();
  const [fallback, miss] = events(d);
  assert.equal(fallback.reason, "not_recorded");
  assert.equal(fallback.nearest, null);
  assert.equal(miss.type, "replay_miss");
  assert.equal(miss.reason, "live_disabled");
  assert.equal(new Date(miss.timestamp).toISOString(), miss.timestamp);
  assert.equal(miss.request.path, "/messages");
  assert.deepEqual(miss.nearest.differs, { method: false, path: false, query: ["a"], body: false, headers: ["anthropic-version"] });
  assert.doesNotMatch(JSON.stringify(miss), /api_key|x-service-key|private-customer-credential/);
  const misses = join(d, "misses");
  assert.doesNotMatch(readFileSync(join(misses, readdirSync(misses)[0] as string), "utf8"), /private-customer-credential/);
});

test("simultaneous identical live calls replay in arrival order", { timeout: 5000 }, async (t) => {
  let releaseFirst: (() => void) | undefined;
  let firstArrived: () => void;
  const arrived = new Promise<void>((resolve) => { firstArrived = resolve; });
  const url = await serve(t, (_req, res) => {
    if (releaseFirst) return res.end("second");
    releaseFirst = () => res.end("first");
    firstArrived();
  });
  const d = dir();
  const capture = await startProxy(config(url, d, { live: "all" }), KEY);
  t.after(capture.close);
  const first = fetch(capture.url);
  await arrived;
  assert.equal(await (await fetch(capture.url)).text(), "second");
  releaseFirst?.();
  assert.equal(await (await first).text(), "first");
  const replay = await startProxy(config(url, d, { live: "none" }), "");
  t.after(replay.close);
  assert.equal(await (await fetch(replay.url)).text(), "first");
  assert.equal(await (await fetch(replay.url)).text(), "second");
});

test("live SSE forwards a complete frame before upstream ends and replays sanitized frames", { timeout: 5000 }, async (t) => {
  let finish: (() => void) | undefined;
  const url = await serve(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(`data: hello ${KEY.slice(0, 12)}`);
    setImmediate(() => res.write(`${KEY.slice(12)}\r\n\r\n`));
    finish = () => res.end("data: bye 🐎\n\n");
  });
  const d = dir();
  const capture = await startProxy(config(url, d, { live: "all" }), KEY);
  t.after(capture.close);
  const live = await fetch(capture.url);
  assert.equal(live.headers.get("content-length"), null);
  const reader = live.body!.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value ?? []).toString(), "data: hello [key]\r\n\r\n");
  finish?.();
  const tail: Buffer[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    tail.push(Buffer.from(chunk.value));
  }
  assert.equal(Buffer.concat(tail).toString(), "data: bye 🐎\n\n");

  const replay = await startProxy(config(url, d, { live: "none" }), "");
  t.after(replay.close);
  const r = await fetch(replay.url);
  assert.equal(r.headers.get("transfer-encoding"), "chunked");
  assert.equal(await r.text(), "data: hello [key]\r\n\r\ndata: bye 🐎\n\n");
  assert.equal(replay.stats.replayed, 1);
});

test("upstream auth failures, including provider error envelopes and SSE errors, are never recorded", async (t) => {
  const url = await serve(t, (req, res) => {
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: error\ndata: {"error":{"type":"authentication_error","message":"${KEY}"}}\n\n`);
    } else {
      res.writeHead(Number(req.url?.slice(1)), { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_api_key", message: KEY } }));
    }
  });
  const d = dir();
  const proxy = await startProxy(config(url, d, { live: "all" }), KEY);
  t.after(proxy.close);
  for (const status of [401, 403, 400]) {
    const r = await fetch(proxy.url + "/" + status);
    assert.equal(r.status, status);
    assert.equal(((await r.json()) as { error: { type: string } }).error.type, "gespann_upstream_auth");
  }
  assert.doesNotMatch(await (await fetch(proxy.url + "/stream")).text(), new RegExp(KEY));
  assert.deepEqual(readdirSync(join(d, "rec")), []);
  assert.deepEqual(events(d).map((e) => [e.type, e.status]), [401, 403, 400, 200].map((status) => ["auth_failure", status]));
});

test("deadlines and size bounds leave events without recording partial answers", { timeout: 5000 }, async (t) => {
  const url = await serve(t, (req, res) => {
    switch (req.url) {
      case "/timeout":
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"partial":');
        break;
      case "/stream-timeout":
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        break;
      case "/stream-over":
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        setTimeout(() => res.end("x".repeat(160)), 20);
        break;
      default:
        res.end("x".repeat(160));
    }
  });
  const d = dir();
  const proxy = await startProxy(config(url, d, { live: "all", timeoutMs: 250, maxBytes: 128 }), KEY);
  t.after(proxy.close);

  assert.equal((await fetch(proxy.url + "/timeout")).status, 504);
  assert.equal((await fetch(proxy.url + "/over")).status, 400);
  assert.equal((await post(proxy.url + "/upload", "x".repeat(160))).status, 400);
  for (const path of ["/stream-timeout", "/stream-over"]) {
    const r = await fetch(proxy.url + path);
    assert.equal(r.status, 200);
    await assert.rejects(r.text());
  }
  assert.deepEqual(events(d).map((e) => [e.type, e.reason]), [
    ["timeout", "deadline_exceeded"], ["oversize", "response_too_large"], ["oversize", "request_too_large"],
    ["timeout", "deadline_exceeded"], ["oversize", "response_too_large"],
  ]);
  assert.deepEqual(readdirSync(join(d, "rec")), []);
});

test("a request for another host never gets the key", async () => {
  const p = await provider();
  const d = dir();
  try {
    const proxy = await startProxy(config(p.url, d), KEY);
    const port = new URL(proxy.url).port;
    for (const target of [`http://127.0.0.1:${new URL(p.url).port}/v1/messages`, "@example.com/v1/messages"]) {
      const head = await new Promise<string>((ok) => {
        const s = connect(Number(port), "127.0.0.1", () => s.end(`POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
        let got = "";
        s.on("data", (b: Buffer) => (got += b.toString()));
        s.on("close", () => ok(got));
      });
      assert.match(head, /^HTTP\/1\.1 400/, target);
    }
    assert.equal(p.calls.length, 0);
    await proxy.close();
  } finally {
    await p.close();
  }
});

test("the budget caps real calls; ignored fields and the base path behave like the provider's", async () => {
  const p = await provider();
  const d = dir();
  try {
    const proxy = await startProxy(config(`${p.url}/api/v1`, d, { auth: "bearer", budget: 1, ignore: ["metadata.user_id"] }), KEY);
    assert.ok(proxy.url.endsWith("/api/v1"), "the app's base address keeps the provider's path");
    await (await post(`${proxy.url}/chat`, { q: 1, metadata: { user_id: "a" } })).text();
    assert.equal(p.calls[0]?.path, "/api/v1/chat");
    assert.equal(p.calls[0]?.headers.authorization, `Bearer ${KEY}`);
    const same = await post(`${proxy.url}/chat`, { q: 1, metadata: { user_id: "b" } });
    assert.equal(same.status, 200, "a call that differs only in an ignored field replays");
    const over = await post(`${proxy.url}/chat`, { q: 2 });
    assert.equal(((await over.json()) as { error: { type: string } }).error.type, "gespann_budget");
    assert.deepEqual(proxy.stats, { replayed: 1, live: 1, missed: 1, overBudget: 1 });
    await proxy.close();
  } finally {
    await p.close();
  }
  assert.equal(callKey("POST", "/x", Buffer.from('{"a":1,"b":2}')), callKey("post", "/x", Buffer.from('{"b":2,"a":1}')));
  assert.notEqual(callKey("POST", "/x", Buffer.from("{}")), callKey("POST", "/y", Buffer.from("{}")));
  assert.notEqual(callKey("GET", "/x?sort=a&sort=b", Buffer.alloc(0)), callKey("GET", "/x?sort=b&sort=a", Buffer.alloc(0)));
});

const git = (d: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", d, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function repo(file: string): RunContext {
  const d = dir();
  git(d, "init", "-q", "-b", "main");
  writeFileSync(join(d, "README.md"), "base\n");
  git(d, "add", "-A");
  git(d, "commit", "-qm", "base");
  const base = git(d, "rev-parse", "HEAD");
  mkdirSync(join(d, file, ".."), { recursive: true });
  writeFileSync(join(d, file), "change\n");
  git(d, "add", "-A");
  git(d, "commit", "-qm", "pr");
  return { root: d, recipeFile: join(d, "verify.yml"), pr: "7", head: git(d, "rev-parse", "HEAD"), base, run: "0123456789ab", work: join(d, "run", "work"), out: join(d, "run", "out") };
}

const recipe = (upstream: string) => `
version: 1
trigger: { paths: ["**"] }
env:
  up: |
    echo "$AI_URL $AI_KEY" > "$GESPANN_WORK/seen"
    curl -s -X POST -H "x-api-key: $AI_KEY" -d '{"q":1}' "$AI_URL/v1/ask" > "$GESPANN_WORK/answer"
  down: "true"
  url: $TEST_COPY_URL
access:
  - name: AI_KEY
    about: AI provider
    paths: ["lib/ai/**"]
    proxy: { upstream: "${upstream}", url: AI_URL, auth: x-api-key, budget: 3 }
`;

test("prepare: the app gets the proxy's address and a placeholder, never the key; the result counts the calls", async () => {
  const p = await providerProcess();
  try {
    const c = repo("web/page.tsx");
    const r = parseRecipe(recipe(p.url));
    const keys = join(c.root, "keys.json");
    writeFileSync(keys, JSON.stringify({ AI_KEY: KEY }));
    const prepared = await prepare(c, r, [], keys);
    assert.ok(prepared.ok, prepared.error);
    const [url, shown] = readFileSync(join(c.work, "seen"), "utf8").trim().split(" ");
    assert.match(url as string, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(shown, PLACEHOLDER);
    assert.deepEqual(JSON.parse(readFileSync(join(c.work, "answer"), "utf8")), { answer: "call 1", path: "/v1/ask" });
    assert.equal(p.calls()[0]?.headers["x-api-key"], KEY);
    for (const f of ["env", "state.json", "context.json", "access.json", "run.log", "proxy-AI_KEY.config.json"]) assert.equal(readFileSync(join(c.work, f), "utf8").includes(KEY), false, f);
    assert.ok(existsSync(join(c.out, "recordings", "AI_KEY")), "the run keeps what it recorded");
    writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
    const f = await finish(c, r, 1000);
    assert.deepEqual(f.judged.access, [{ name: "AI_KEY", about: "AI provider", real: true, recorded: true, why: "recorded answers first; a call without one may go to the real service (up to 3) · 0 replayed, 1 real, 0 without an answer" }]);
  } finally {
    await p.close();
  }
});

test("prepare: a PR from a fork gets recordings only, whatever key is stored", async () => {
  const p = await providerProcess();
  try {
    const c = repo("lib/ai/client.ts");
    const r = parseRecipe(recipe(p.url));
    const keys = join(c.root, "keys.json");
    writeFileSync(keys, JSON.stringify({ AI_KEY: KEY }));
    assert.ok((await prepare(c, r, [], keys, true)).ok);
    assert.equal(p.calls().length, 0, "a fork's call never reaches the provider");
    const [event] = readFileSync(join(c.out, "proxy-events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(event.type, "replay_miss");
    assert.match(readFileSync(join(c.work, "answer"), "utf8"), /gespann_replay_miss/);
    writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
    const f = await finish(c, r, 1000);
    assert.equal(f.judged.access?.[0]?.real, false);
    assert.match(f.judged.access?.[0]?.why ?? "", /^recorded answers only: the PR comes from a fork.* · 0 replayed, 0 real, 1 without an answer$/);
    assert.equal(f.judged.access?.[0]?.recorded, true, "recorded answers, not a fake");
    const comment = accessLines(f.judged.access ?? [], true).join("\n");
    assert.match(comment, /\*\*Recorded answers of AI provider\*\*, replayed instead of the live service: recorded answers only: .* · 0 replayed, 0 real, 1 without an answer\./);
    assert.doesNotMatch(comment, /Tested against a fake/);
  } finally {
    await p.close();
  }
});

test("prepare: a repair replays the first attempt's recordings even for changed provider code", async (t) => {
  const p = await providerProcess();
  t.after(p.close);
  const first = repo("lib/ai/client.ts");
  t.after(() => rmSync(first.root, { recursive: true, force: true }));
  const r = parseRecipe(recipe(p.url));
  const keys = join(first.root, "keys.json");
  const run = async (c: RunContext) => {
    writeFileSync(keys, JSON.stringify({ AI_KEY: KEY }));
    try {
      const prepared = await prepare(c, r, [], keys);
      assert.ok(prepared.ok, prepared.error);
      return JSON.parse(readFileSync(join(c.work, "answer"), "utf8"));
    } finally {
      writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "nothing to test", checks: [], proof: [] }));
      await finish(c, r, 1000);
    }
  };
  assert.equal((await run(first)).answer, "call 1");
  const next = join(first.root, "repair");
  const second = { ...first, run: "abcdef012345", work: join(next, "work"), out: join(next, "out"), previousAttempt: join(first.root, "run") };
  assert.equal((await run(second)).answer, "call 1");
  assert.equal(p.calls().length, 1);
});

test("prepare: a configured consumer probe must reach the proxy before testing", async (t) => {
  for (const reachable of [false, true]) {
    const c = repo("web/page.tsx");
    t.after(() => rmSync(c.root, { recursive: true, force: true }));
    const r = parseRecipe(recipe("http://127.0.0.1:1/v1"));
    // Use the advertised URL in a separate process, after env.up gave it to the consumer.
    const host = reachable ? '$(cut -d" " -f1 "$GESPANN_WORK/seen")' : "http://127.0.0.1:1";
    r.access[0]!.proxy = { ...r.access[0]!.proxy!, ready: `address="${host}"; curl -fsS "${"$"}{address%/v1}/__gespann/health"` };
    try {
      const prepared = await prepare(c, r, [], undefined, true);
      assert.equal(prepared.ok, reachable, prepared.error);
      if (!reachable) assert.match(prepared.error ?? "", /consumer of AI provider could not reach its recording proxy/);
    } finally {
      await finish(c, r, 1000);
    }
  }
});

test("proxy faults identify the check active when the request started", { timeout: 5000 }, async (t) => {
  const d = dir();
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const progress = join(d, "progress.json");
  let received: (release: () => void) => void;
  const inFlight = new Promise<() => void>((resolve) => { received = resolve; });
  const url = await serve(t, (req, res) => {
    res.writeHead(403);
    if (req.url === "/slow") received(() => res.end());
    else res.end();
  });
  const cfg = { ...config(url, d, { live: "all" }), progress };
  const proxy = await startProxy(cfg, KEY);
  try {
    await (await fetch(proxy.url + "/fast")).text();
    writeFileSync(progress, JSON.stringify({ checks: [{ result: "pass" }, { id: "check-b", result: "running" }] }));
    const pending = fetch(proxy.url + "/slow");
    const release = await inFlight;
    writeFileSync(progress, JSON.stringify({ checks: [{ result: "pass" }, { result: "fail" }, { result: "running" }] }));
    release();
    await (await pending).text();
    assert.deepEqual(events(d).map((e) => e.check), [null, { position: 2, id: "check-b" }]);
    assert.ok(events(d).every((e) => e.type === "auth_failure"));
  } finally {
    await proxy.close();
  }
});

test("gespann proxy refuses a --budget without a whole number", () => {
  for (const budget of [["--budget"], ["--budget", ""], ["--budget", " "], ["--budget", "ten"]]) {
    const r = spawnSync(process.execPath, ["src/bin.ts", "proxy", "anthropic", "--recordings", dir(), ...budget], { encoding: "utf8", timeout: 20000 });
    assert.notEqual(r.status, 0, budget.join(" "));
    assert.match(r.stderr, /--budget: a whole number/);
  }
});

test("setup and repair learn to put an HTTP API behind the proxy", () => {
  const text = setupPrompt({ repo: "o/r", repoDir: "/r", projectDir: "/p", criteria: "" });
  assert.match(text, /give the entry a `proxy`/);
  assert.match(text, /presets: anthropic, openai, openrouter, mistral/);
});

test("managed runs send each provider its approved key even when the proposed upstream differs", async (t) => {
  const first = await providerProcess();
  const second = await providerProcess();
  t.after(first.close);
  t.after(second.close);
  const c = repo("lib/ai/client.ts");
  const proposed = parseRecipe(recipe(second.url));
  const other = { ...parseRecipe(recipe(first.url)).access[0]!, name: "SEARCH_KEY" };
  other.proxy = { ...other.proxy!, url: "SEARCH_URL" };
  proposed.access.push(other);
  proposed.env.up += '\ncurl -s "$SEARCH_URL/search" > "$GESPANN_WORK/search"';
  const approved = structuredClone(proposed.access);
  approved[0]!.proxy!.upstream = first.url;
  approved[1]!.proxy!.upstream = second.url;
  const keys = join(c.root, "keys.json");
  const uses = approved.map(({ name, about }) => ({ name, about, real: true, why: "the PR changes lib/ai/client.ts" }));
  const searchKey = "GESPANN_FIXTURE_SEARCH";
  writeFileSync(keys, JSON.stringify({ policy: { access: approved, uses, grant: ["AI_KEY", "SEARCH_KEY"], instruction: "Review the access change." }, keys: { AI_KEY: KEY, SEARCH_KEY: searchKey } }));
  const prepared = await prepare(c, proposed, [], keys);
  try {
    assert.ok(prepared.ok, prepared.error);
    assert.match(prepared.accessNotice ?? "", /not the approved one and does not apply/);
    assert.deepEqual(first.calls().map((call) => call.headers["x-api-key"]), [KEY]);
    assert.deepEqual(second.calls().map((call) => call.headers["x-api-key"]), [searchKey]);
    assert.ok(readFileSync(join(c.work, "seen"), "utf8").includes(PLACEHOLDER));
  } finally {
    writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "SKIP", summary: "done", checks: [], proof: [] }));
    await finish(c, proposed, 1000);
  }
});
