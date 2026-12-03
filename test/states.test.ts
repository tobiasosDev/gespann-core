// The loading, error and not-found states (web/src/components/ui/states.tsx and the App around them), rendered to
// HTML through Vite, so the test sees what the app ships.
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

let vite: ViteDevServer;
// Loaded through Vite at runtime; the root tsconfig does not compile JSX, so the modules stay untyped here.
let ui: Record<string, any>;
let live: Record<string, any>;
let app: Record<string, any>;

before(async () => {
  vite = await createServer({ configFile: false, root: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  ui = await vite.ssrLoadModule("/src/components/ui.tsx");
  live = await vite.ssrLoadModule("/src/live.ts");
  app = await vite.ssrLoadModule("/src/App.tsx");
});
after(() => vite?.close());

const settle = () => new Promise<void>((r) => setImmediate(r));
/** The text a reader sees, without tags. */
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** Answers every request for `path` with `answer` ("offline": the server is not reached). */
function serve(answers: Record<string, { status: number; body: unknown } | "offline">) {
  mock.method(globalThis, "fetch", async (url: string) => {
    const a = answers[String(url).replace(/^\/api/, "")];
    if (a === undefined || a === "offline") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
}

/** Renders the App at `pathname` once the store holds the answers for `paths`. */
async function renderApp(pathname: string, paths: string[]) {
  Object.defineProperty(globalThis, "location", { value: { pathname, search: "", hash: "" }, configurable: true });
  const stops = paths.map((p) => live.watch(p, () => undefined));
  await settle();
  try {
    return renderToStaticMarkup(h(app.App));
  } finally {
    for (const stop of stops) stop();
    await settle();
  }
}

test("a 401 says the user is signed out and offers Sign in again, not someone else's account and not Try again", () => {
  const out = renderToStaticMarkup(h(ui.ErrorState, { status: 401, detail: "sign in first", what: "the run", onRetry: () => {} }));
  assert.match(out, /You are signed out/);
  assert.match(out, /Sign in again/);
  assert.doesNotMatch(out, /Try again/);
  assert.doesNotMatch(out, /account you are not signed in with/);
  // A 403 stays its own case.
  assert.notEqual(ui.failureText(ui.failureOf(403)).title, ui.failureText(ui.failureOf(401)).title);
});

test("headings read right for plural and possessive things", () => {
  assert.equal(ui.failureText("server", "the projects").title, "The projects did not load");
  assert.equal(ui.failureText("other", "your mail settings").title, "Your mail settings did not load");
  // A missing thing gets a heading that names no thing, plural or not.
  assert.equal(ui.failureText("missing", "the release notes").title, "Nothing at this address");
  assert.equal(ui.failureText("server").title, "This did not load");
});

test("a server error is amber with Try again and its status; gespann's own failure is never red", () => {
  const out = renderToStaticMarkup(h(ui.ErrorState, { status: 502, detail: "Bad Gateway", what: "the run", onRetry: () => {} }));
  assert.match(out, /The run did not load/);
  assert.match(out, /Try again/);
  assert.match(out, /Status 502: Bad Gateway/);
  assert.match(out, /text-warn/);
  assert.doesNotMatch(out, /text-bad/);
});

test("offline shows no browser jargon; a 404 offers the way back as the main button", () => {
  const offline = renderToStaticMarkup(h(ui.ErrorState, { status: 0, detail: "Failed to fetch", onRetry: () => {} }));
  assert.match(offline, /gespann is not reachable/);
  assert.doesNotMatch(offline, /Failed to fetch/);
  const missing = renderToStaticMarkup(h(ui.ErrorState, { page: true, status: 404, detail: "run not found", onRetry: () => {}, back: (cls: string) => h("a", { href: "/projects", className: cls }, "Go to projects") }));
  assert.match(missing, /<h1[^>]*>Nothing at this address<\/h1>/);
  assert.doesNotMatch(missing, /Try again/);
  assert.match(missing, /<a href="\/projects" class="[^"]*bg-primary/);
});

test("Loading has a page variant: heading bars and a card of rows, invisible for the first 300 ms", () => {
  const out = renderToStaticMarkup(h(ui.Loading, { page: true, label: "Loading the run" }));
  assert.match(out, /role="status"/);
  assert.match(out, /aria-label="Loading the run"/);
  assert.match(out, /ui-appear-late/);
  assert.match(out, /rounded-lg border/, "the rows sit in a card");
});

test("when /me fails the App says gespann is not answering, never shows sign-in", async () => {
  serve({ "/me": { status: 500, body: { error: "database is locked" } } });
  const out = await renderApp("/projects", ["/me"]);
  mock.restoreAll();
  assert.match(text(out), /gespann is not answering/);
  assert.match(text(out), /Try again/);
  assert.doesNotMatch(out, /\/auth\/github/);
  assert.doesNotMatch(text(out), /Continue with GitHub/);
});

test("when /me is not reached the App says gespann is not reachable", async () => {
  serve({ "/me": "offline" });
  const out = await renderApp("/", ["/me"]);
  mock.restoreAll();
  assert.match(text(out), /gespann is not reachable/);
  assert.doesNotMatch(out, /\/auth\/github/);
});

test("an address the app does not know shows Not found instead of the projects", async () => {
  serve({ "/me": { status: 200, body: { user: { id: 1, login: "a", name: null, avatar: null }, githubReady: true, installUrl: null } }, "/projects": { status: 200, body: { projects: [] } } });
  const out = await renderApp("/nope", ["/me", "/projects"]);
  mock.restoreAll();
  assert.match(out, /<title>Not found · gespann<\/title>/);
  assert.match(text(out), /Nothing at this address/);
  assert.doesNotMatch(text(out), /No projects yet/);
});

test("the stale banner stays away while something on screen failed outright and shows its own error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // /a loaded and then failed (stale); /b never loaded.
  let n = 0;
  mock.method(globalThis, "fetch", async (url: string) => {
    if (String(url).endsWith("/stale-b")) return new Response("{}", { status: 503 });
    if (n++ === 0) return new Response('{"ok":1}', { status: 200 });
    throw new TypeError("Failed to fetch");
  });
  const stopA = live.watch("/stale-a", () => undefined, () => true, 1000);
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(live.staleNow()?.offline, true, "data that could not refresh is stale");
  const stopB = live.watch("/stale-b", () => undefined);
  await settle();
  assert.equal(live.staleNow(), null, "the error card on screen says it already");
  stopB();
  await settle();
  assert.equal(live.staleNow()?.offline, true);
  stopA();
  await settle();
  mock.restoreAll();
});
