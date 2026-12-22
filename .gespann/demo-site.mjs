import { execFileSync } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout } from "node:timers/promises";
import { failingDemoTestFile, readOptional, sharedDisplayOnlyFile } from "./restart-state.mjs";
import { mixedRetrySupported, retrySeedPath } from "./fixture-retry.mjs";
import { mixedRepairPages, setupReleaseFile, setupReleasePath } from "./fixture-repair.mjs";
import { runDetailsFile, runDetailsPath } from "./fixture-goal.mjs";
import { requestSpeedDetail, requestSpeedFile, requestSpeedPath, requestSpeedWhat } from "./fixture-request-speed.mjs";
import { checkoutConfirmed, checkoutModes } from "./fixture-checkout.mjs";
import { quoteEntries, quoteKey, quoteScenarioFile } from "./fixture-quote.mjs";

/** @param {import("node:net").Server} server */
function port(server) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The demo server has no TCP port.");
  return address.port;
}

const captureProfile = process.env.ACCEPTANCE_CAPTURE_PROFILE;
const releaseSeeded = process.env.DEMO_RELEASE_SEEDED === "1";
const mixedRetrySeeded = process.env.DEMO_MIXED_RETRY === "1";
const quoteScenario = existsSync(quoteScenarioFile) ? JSON.parse(readFileSync(quoteScenarioFile, "utf8")) : null;

const galleryPages = new Map([
  ["/delivery", {
    status: 503,
    title: "Delivery estimates unavailable",
    detail: "The demo delivery service has no quote available for this address.",
    background: "#ffe29a",
    color: "#3f2e05",
  }],
]);

if (process.argv[2] === "check") {
  const response = await fetch(process.env.DEMO_URL);
  if (!response.ok) throw new Error(`Demo site returned HTTP ${response.status}`);
  // With the parcel block the recipe has no quote provider (fixture-access.mjs).
  if (!quoteScenario && !process.env.PARCELS_URL) {
    const quote = await fetch(new URL("/quote", process.env.DEMO_URL));
    if (!quote.ok || !(await quote.text()).includes(process.env.DEMO_PROVIDER_KEY ? "keyed stand-in" : "fake")) {
      throw new Error("Demo quote provider did not respond as expected");
    }
  }
  if (releaseSeeded) {
    const seed = await fetch(new URL(retrySeedPath, process.env.DEMO_URL));
    if (!seed.ok || (await seed.json()).release !== "Demo PR #42") throw new Error("Demo release seed is missing");
  }
  if (captureProfile) {
    // The Docker container becomes "running" before Xvfb is ready to accept clients.
    for (let attempt = 0; ; attempt++) {
      try {
        execFileSync("xdpyinfo", [], { stdio: "ignore" });
        break;
      } catch (error) {
        if (attempt === 49) throw error;
        await setTimeout(100);
      }
    }
    if (captureProfile === "ssh" && readOptional(sharedDisplayOnlyFile)) {
      // Leave the Xvfb PID file for normal SSH cleanup and let the next sandbox
      // command inherit the shared host DISPLAY from sshd.
      rmSync(join(homedir(), ".gespann-display"), { force: true });
    }
  }
} else {
  let newWelcome = false;
  const checkoutPasses = process.env.ACCEPTANCE_PRE_EXISTING === "1" &&
    process.env.GESPANN_PR === "42" && process.env.GESPANN_HEAD === process.env.GESPANN_BASE &&
    readOptional(failingDemoTestFile) === checkoutModes.basePasses;
  const smokeModule = join(process.cwd(), "smoke", "server.mjs");
  const smokePage = existsSync(smokeModule) ? (await import(pathToFileURL(smokeModule).href)).smokePage : null;
  const runDetails = existsSync(runDetailsFile) ? readFileSync(runDetailsFile) : null;
  const speedModule = join(process.cwd(), requestSpeedFile);
  const requestSpeed = existsSync(speedModule) ? await import(pathToFileURL(speedModule).href) : null;
  const server = createServer(async (req, res) => {
    if (smokePage?.(req, res)) return;
    if (req.method === "GET" && req.url === requestSpeedPath && requestSpeed) {
      // Model local request work with a stable latency margin between revisions.
      await setTimeout(requestSpeed.delayMs);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><title>${requestSpeedWhat}</title><main><h1>${requestSpeedWhat}</h1><p>${requestSpeedDetail}</p></main>`);
      return;
    }
    if (req.url === runDetailsPath && runDetails) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(runDetails);
      return;
    }
    if (req.url === "/fixture-quote-provider") {
      const keyed = Boolean(req.headers.authorization);
      const valid = !keyed || req.headers.authorization === `Bearer ${quoteKey}`;
      res.writeHead(valid ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify(valid ? { quote: "Delivery tomorrow", mode: keyed ? "keyed stand-in" : "fake" } : { error: "Invalid fixture key" }));
      return;
    }
    if (req.url === "/quote") {
      try {
        const { quote } = await import(pathToFileURL(join(process.cwd(), "provider-client.mjs")).href);
        const entry = quoteScenario && quoteEntries[quoteScenario.provider];
        const requests = entry
          ? quoteScenario.destinations.map((destination) => quote(`${process.env[entry.url]}/quotes/${destination}`, process.env[entry.name]))
          : [quote(`http://127.0.0.1:${port(server)}/fixture-quote-provider`, process.env.DEMO_PROVIDER_KEY)];
        const results = await Promise.all(requests);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><meta charset="utf-8"><title>Demo quote</title><h1>Demo quote</h1>${results.map((result) => `<p>${result.quote}</p><p>Provider: ${result.mode}</p>`).join("")}`);
      } catch (error) {
        const replayMiss = error.cause?.type === "gespann_replay_miss";
        res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><meta charset="utf-8"><title>Demo quote unavailable</title><h1>Demo quote unavailable</h1>${replayMiss ? "<p>No recorded answer is available (gespann_replay_miss).</p>" : ""}`);
      }
      return;
    }
    const repairPage = mixedRepairPages.find(({ file }) => req.url === `/${file}`);
    if (repairPage && existsSync(repairPage.file)) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      createReadStream(repairPage.file).pipe(res);
      return;
    }
    if (req.url === setupReleasePath && existsSync(setupReleaseFile)) {
      const seed = readOptional(join(process.env.GESPANN_WORK, setupReleaseFile));
      const summary = seed && JSON.parse(seed).summary;
      res.writeHead(summary ? 200 : 503, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Release summary</title><h1>Release summary</h1><p>${summary ?? "No release summary was loaded."}</p>`);
      return;
    }
    if (req.url === "/release-47") {
      const module = join(process.cwd(), "release-47.mjs");
      if (!existsSync(module)) { res.writeHead(404).end(); return; }
      const release = (await import(pathToFileURL(module).href)).release;
      const record = release(process.env.GESPANN_WORK);
      const draft = release(process.env.GESPANN_WORK, "release-48.json");
      res.writeHead(record ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
      res.end(record ? `<!doctype html><title>Release</title><h1>${record.name}</h1><p>Status: ${record.status}</p>${draft ? `<h2>${draft.name}</h2><p>Status: ${draft.status}</p>` : ""}` : "<h1>Release not found</h1>");
      return;
    }
    if (req.url === "/signup") {
      const setting = join(process.cwd(), "operator-settings.mjs");
      const enabled = existsSync(setting) ? (await import(pathToFileURL(setting).href)).signupsEnabled : true;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>Signups</title><main><h1>${enabled ? "Signups open" : "Signups closed"}</h1><p>${enabled ? "New users can sign up." : "The operator has not enabled new signups."}</p></main>`);
      return;
    }
    if (req.url === "/flags" || req.url === "/flags?state=on" || req.url === "/flags?state=off") {
      if (req.url.endsWith("=on")) newWelcome = true;
      if (req.url.endsWith("=off")) newWelcome = false;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<h1>Demo feature flags</h1><p>new-welcome: ${newWelcome ? "on" : "off"}</p><a href="/flags?state=off">Turn off</a> <a href="/flags?state=on">Turn on</a> <a href="/">Demo page</a>`);
      return;
    }
    if (req.url === retrySeedPath) {
      res.writeHead(releaseSeeded ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(releaseSeeded
        ? { release: "Demo PR #42", ...(mixedRetrySeeded ? { mixedRetry: true } : {}) }
        : { error: "Demo release data is missing" }));
      return;
    }
    const gallery = process.env.ACCEPTANCE_SCREENSHOT_GALLERY === "1";
    if (req.url === "/checkout" && (gallery || mixedRetrySupported || process.env.ACCEPTANCE_PRE_EXISTING === "1")) {
      if (!existsSync("checkout.html")) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (checkoutPasses) {
        res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${checkoutConfirmed}</title>
          <body style="background:#e2f5e8;color:#164a2b;font:22px system-ui;margin:72px">
          <main><p>acceptance-fixture / gespann-demo</p><h1>${checkoutConfirmed}</h1>
          <p>Your demo order has been placed. The cart is empty.</p></main></body></html>`);
      } else {
        createReadStream("checkout.html").pipe(res);
      }
      return;
    }
    const page = gallery && galleryPages.get(req.url);
    if (page) {
      res.writeHead(page.status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${page.title}</title>
        <body style="background:${page.background};color:${page.color};font:22px system-ui;margin:72px">
        <main><p>acceptance-fixture / gespann-demo</p><h1>${page.title}</h1>
        <p>${page.detail}</p></main></body></html>`);
      return;
    }
    if (captureProfile && req.url === "/recording") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Demo PR #42</title>
        <body style="background:#101827;color:#f8fafc;font:32px system-ui;margin:72px">
        <main><p>${captureProfile === "ssh" ? "SSH" : "Docker"} sandbox display</p><h1>Demo PR #42</h1>
        <p>Browser running for <output>0</output> seconds</p></main>
        <script>const start = performance.now();
        setInterval(() => document.querySelector('output').value =
          ((performance.now() - start) / 1000).toFixed(1), 100);</script></body></html>`);
      return;
    }
    if (req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const home = readFileSync("index.html", "utf8").replace("<body ", `<body data-new-welcome="${newWelcome ? "on" : "off"}" `);
    res.end(quoteScenario ? home.replace("</main>", '<p><a href="/quote">Get delivery quote</a></p></main>') : home);
  });
  server.listen(0, "127.0.0.1", () => {
    appendFileSync(process.env.GESPANN_ENV, `DEMO_URL=http://127.0.0.1:${port(server)}\n`);
  });
}
