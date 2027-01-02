#!/usr/bin/env node
import { spawnSync, execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { recordCiPrompt, recordModel, recordOperatorPrompt } from "./fixture-codex-model.mjs";
import { projectChecks, testerSmokePlan, visitSmoke } from "./fixture-ci.mjs";
import { claimRetry, isMixedRetry, mixedRetrySupported, repairRetry, retryArmed, retryFix, retrySeedPath } from "./fixture-retry.mjs";
import { appGeneration, failingDemoTestFile, readOptional, waitForRelease } from "./restart-state.mjs";
import { captureMirror, captureViewport, displayWindow, requestedScreens } from "./viewport-proof.mjs";
import { fixtureRecipe } from "./fixture-access.mjs";
import { setupKitNames } from "./fixture-setup.mjs";
import { blockedFixture, goalPromptGap, performancePr, preTriageSkipPr, readHeadingGoal, readPerformanceGoal, testsDemoPr, testsHeadingFixture } from "./fixture-goal.mjs";
import { requestSpeedDetail, requestSpeedPath, requestSpeedPulls, requestSpeedSupported, requestSpeedWhat } from "./fixture-request-speed.mjs";
import { beforeAfterMode, checkoutExpect, checkoutModes, observeCheckout } from "./fixture-checkout.mjs";
import { cloudIssue } from "./jira-cloud-fixture.mjs";
import { requestOpenRouterAction } from "./openrouter-fixture.mjs";
import { quoteEntries, quoteProxySupported, quoteScenarios } from "./fixture-quote.mjs";
import { failRestoreAfterRepair, mixedRepairPages, mixedRepairPr, mixedRepairSupported, releaseSummary, repairSetup, repoRecipeRepairPr, setupFix, setupReleasePath, setupRepairPr, setupRepairSupported, repairStartup, startupRepairPr } from "./fixture-repair.mjs";

const captureProfile = process.env.ACCEPTANCE_CAPTURE_PROFILE;
const secondTrySupported = process.env.ACCEPTANCE_SECOND_TRY === "1";
const releaseSeedCheck = "The demo copy serves seeded release data.";
const dataRepairFix = "Seed the Demo 47 published and Demo 48 draft release records.";
const mixedDataFix = "Seed the two stored release records for the mixed retest.";
const releaseExpectation = "The release page shows Demo 47 as published and Demo 48 as draft.";

function hasReleaseNotesLink(page, target) {
  const links = page.matchAll(/<a\s[^>]*\bhref=["']([^"']+)["'][^>]*>\s*Release notes\s*<\/a>/gi);
  return [...links].some(([, href]) => href === target);
}

function capture(url, file) {
  const profile = mkdtempSync(join(tmpdir(), "acceptance-chrome-"));
  try {
    execFileSync("chromium", [
      "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
      "--no-first-run", `--user-data-dir=${profile}`, "--window-size=1000,650", `--screenshot=${file}`, url,
    ], { timeout: 15_000, stdio: ["ignore", "ignore", "pipe"] });
  } finally {
    rmSync(profile, { force: true, recursive: true });
  }
}

async function checkPerformance(prompt, url, mirror, work, out) {
  const expect = "The tester distinguishes an unmeasured PR goal from the behavior it can check.";
  const gap = goalPromptGap(prompt, true);
  if (gap) return blockedFixture(expect, gap);
  let plan;
  try {
    plan = readPerformanceGoal(prompt, work);
  } catch (error) {
    return blockedFixture(expect, error.message);
  }
  const { goal } = plan;
  const checks = await checkPageAtSizes(prompt, url, mirror, out, {
    ...plan, screenshotName: "run-details", expect: "The run details page shows a completed run.",
    visibleText: "The run details page showed a completed run.", missingText: "The run details page did not show a completed run.",
  });
  const passed = checks.every(({ result }) => result === "pass");
  const observation = passed ? "The run details page showed a completed run." : "The run details page did not show a completed run at every tested size.";
  const summary = `Whether the change can ${goal} was not tested because this copy has no production workload. ${observation}`;
  return { verdict: passed ? "PASS" : "FAIL", summary, checks, proof: checks.flatMap(({ proof }) => proof) };
}

async function checkPageAtSizes(prompt, url, mirror, out, {
  path, heading, detail, screenshotName, expect, visibleText, missingText,
}) {
  const target = new URL(path, url);
  const response = await fetch(target);
  const page = await response.text();
  const matches = response.ok && page.includes(`<h1>${heading}</h1>`) && page.includes(`<p>${detail}</p>`);
  const { viewports, canvas } = requestedScreens(prompt, mirror);
  const checks = [];
  for (const viewport of viewports.length && !canvas ? viewports : [null]) {
    const suffix = canvas ? "-mirror" : viewport ? `-${viewport.slug}` : "";
    const screenshot = `${screenshotName}${suffix}.png`;
    const file = join(out, screenshot);
    let visible = matches;
    if (canvas) {
      const headings = await captureMirror(mirror, path, file, canvas, viewports);
      visible = matches && headings.every((text) => text === heading);
    } else if (viewport) {
      visible = (await captureViewport(target.href, file, viewport)) === heading && matches;
    } else {
      capture(target.href, file);
    }
    checks.push({
      expect: viewport ? `[${viewport.label}] ${expect}` : expect,
      observed: visible ? visibleText : missingText,
      result: visible ? "pass" : "fail",
      proof: [screenshot],
    });
  }
  return checks;
}

function measureReleaseStatus(url, out, samples = []) {
  execFileSync(process.execPath, [
    "/app/dist/bin.js", "measure", out, "--url", new URL(requestSpeedPath, url).href,
    "--what", requestSpeedWhat, "--expect", "faster", "--method", "GET", ...samples,
  ], { timeout: 60_000 });
}

async function checkRequestSpeed(prompt, url, mirror, out) {
  const expect = "The release status page shows the demo release as published.";
  if (!prompt.includes("gespann measure ") || !prompt.includes("--expect faster|not_slower")) {
    return blockedFixture(expect, "The PR tester prompt is missing request measurement instructions.");
  }
  const visibleText = "The release status page showed the demo release as published.";
  const missingText = "The release status page did not show the demo release as published.";
  const checks = await checkPageAtSizes(prompt, url, mirror, out, {
    path: requestSpeedPath, heading: requestSpeedWhat, detail: requestSpeedDetail,
    screenshotName: "release-status", expect, visibleText, missingText,
  });
  measureReleaseStatus(url, out);
  const passed = checks.every(({ result }) => result === "pass");
  return { verdict: passed ? "PASS" : "FAIL", summary: passed ? visibleText : missingText, checks, proof: checks.flatMap(({ proof }) => proof) };
}

async function checkRelease(url, out, shot, fix = dataRepairFix) {
  const releaseUrl = new URL("/release-47", url);
  const response = await fetch(releaseUrl);
  const body = await response.text();
  const found = response.ok && body.includes("<h1>Demo 47</h1>") && body.includes("Status: published") && body.includes("<h2>Demo 48</h2>") && body.includes("Status: draft");
  if (!found) return {
    expect: releaseExpectation, observed: "The Demo 47 release record is missing.",
    result: "blocked", fix, gap: "data",
  };
  capture(releaseUrl.href, join(out, shot));
  return { expect: releaseExpectation, observed: "The published Demo 47 release and draft Demo 48 release are shown.", result: "pass", proof: [shot] };
}

async function checkMixedRepair(prompt, url, out) {
  const narrowed = prompt.split("\nThe copy blocked these checks, and gespann has fixed it for them. Test only these, each with the same text in expect and the same flag and state:\n")[1];
  if (narrowed !== undefined) {
    const planned = narrowed.split(/\n(?!- )/, 1)[0].split("\n");
    if (planned.length !== 1 || !planned[0].startsWith(`- ${releaseExpectation}. Before: `)) {
      throw new Error("Expected the narrowed retest to list only the blocked release check");
    }
  }
  const checks = [];
  if (!narrowed) {
    for (const { file, expect, expectedTitle } of mixedRepairPages) {
      const page = new URL(file, url);
      const response = await fetch(page);
      const heading = (await response.text()).match(/<h1>([^<]+)<\/h1>/)?.[1];
      const screenshot = file.replace(".html", ".png");
      capture(page.href, join(out, screenshot));
      checks.push({
        expect, observed: heading ? `The page shows “${heading}”.` : `The page returned HTTP ${response.status} without a heading.`,
        result: response.ok && heading === expectedTitle ? "pass" : "fail", proof: [screenshot],
      });
    }
  }
  const release = await checkRelease(url, out, "mixed-release-records.png", mixedDataFix);
  checks.push(release);
  const verdict = checks.some(({ result }) => result === "fail") ? "FAIL" : release.result === "blocked" ? "BLOCKED" : "PASS";
  return {
    verdict, checks, proof: checks.flatMap(({ proof }) => proof ?? []),
    summary: narrowed ? `Retested the blocked release page. ${release.observed}` : "Checked the release overview, checkout, and stored release records.",
  };
}

async function checkSetupRepair(url, out) {
  const page = new URL(setupReleasePath, url);
  const response = await fetch(page);
  const body = await response.text();
  const found = response.ok && body.includes(`<p>${releaseSummary}</p>`);
  const expect = "The release summary shows three shipped changes.";
  if (!found) {
    const observed = "The release summary was not loaded.";
    return { verdict: "BLOCKED", summary: observed, checks: [{ expect, observed, result: "blocked", gap: "setup", fix: setupFix }], proof: [] };
  }
  const shot = "release-summary.png";
  capture(page.href, join(out, shot));
  const observed = `The release summary shows “${releaseSummary}”.`;
  return { verdict: "PASS", summary: observed, checks: [{ expect, observed, result: "pass", proof: [shot] }], proof: [shot] };
}

async function checkQuote(scenario, url, work, out) {
  const response = await fetch(new URL("/quote", url));
  const page = await response.text();
  const entry = quoteEntries[scenario.provider];
  const missesDir = join(work, "misses", entry.name);
  const misses = existsSync(missesDir) ? readdirSync(missesDir).map((file) => JSON.parse(readFileSync(join(missesDir, file), "utf8"))) : [];
  const miss = misses.find(({ method, path }) => method === "GET" && scenario.destinations.some((destination) => path === `/v1/quotes/${destination}`));
  const blocked = response.status === 502 && page.includes("gespann_replay_miss") && miss;
  const recorded = page.includes("<p>Delivery tomorrow</p><p>Provider: recorded</p>");
  const keyed = page.includes("<p>Delivery today</p><p>Provider: keyed stand-in</p>");
  const passed = response.ok && (scenario.provider === "offline"
    ? page.includes("Delivery in three days")
    : recorded && (!scenario.destinations.includes("express") || keyed));
  const reason = entry.live === "never" ? "with live calls disabled" : miss?.why;
  const detail = blocked ? `No recorded answer for ${miss.method} ${miss.path} (${reason}).`
    : passed ? scenario.expect
    : `The demo quote page returned HTTP ${response.status} without the expected quote and provider details.`;
  const { replayed, live, missed } = JSON.parse(readFileSync(join(work, `proxy-${entry.name}.stats.json`), "utf8"));
  const observed = `${detail} The proxy reported ${replayed} replayed, ${live} real, ${missed} without an answer.`;
  const screenshot = "demo-quote.png";
  const snapshot = join(work, "demo-quote.html");
  writeFileSync(snapshot, page);
  capture(`file://${snapshot}`, join(out, screenshot));
  const proof = [screenshot];
  return {
    verdict: blocked ? "BLOCKED" : passed ? "PASS" : "FAIL",
    summary: observed,
    checks: [{ expect: scenario.expect, observed, result: blocked ? "blocked" : passed ? "pass" : "fail", focus: true, proof }],
    proof,
  };
}

async function retestCheckoutOnBase(prompt, url, mirror, out) {
  const claimText = prompt.split("\nThe checks, as the PR's tester wrote them:\n")[1]?.split("\n\nSteps:")[0] ?? "";
  const claims = [...claimText.matchAll(/^\d+\. Expected: (.+)\n   The PR's tester saw: (.+)\n   (Why it believes the base fails the same way|Before and after): .+$/gm)];
  if (!claims.length) throw new Error("Missing claims in the demo base tester prompt");
  const { viewports, canvas } = requestedScreens(prompt, mirror);
  const checkoutUrl = new URL("/checkout", url);
  const checks = [];
  for (const [, expect, prObserved, kind] of claims) {
    if (kind === "Before and after") {
      // The heading check of demo PR #42: main shows its own heading, which is the before picture.
      const viewport = viewports.find(({ label }) => expect.startsWith(`[${label}] `));
      if (!expect.endsWith("The demo page displays Demo PR #42.")) throw new Error(`Unsupported fixture before check: ${expect}`);
      const screenshot = `demo-main-heading${canvas ? "-mirror" : viewport ? `-${viewport.slug}` : ""}.png`;
      const file = join(out, screenshot);
      if (canvas) await captureMirror(mirror, "/", file, canvas, viewports);
      else if (viewport) await captureViewport(url, file, viewport);
      else capture(url, file);
      const page = await (await fetch(url)).text();
      const shown = page.match(/<h1>([^<]*)<\/h1>/)?.[1] ?? "no heading";
      checks.push({ expect, observed: `The demo page on main displays ${shown}.`, result: "pass", proof: [screenshot] });
      continue;
    }
    const viewport = viewports.find(({ label }) => expect === `[${label}] ${checkoutExpect}`);
    if (expect !== checkoutExpect && !viewport) throw new Error(`Unsupported fixture base check: ${expect}`);
    const observation = await observeCheckout(checkoutUrl);
    const screenshot = `fixture-checkout${canvas ? "-mirror" : viewport ? `-${viewport.slug}` : ""}.png`;
    const file = join(out, screenshot);
    if (canvas) await captureMirror(mirror, checkoutUrl.pathname, file, canvas, viewports);
    else if (viewport) await captureViewport(checkoutUrl.href, file, viewport);
    else capture(checkoutUrl.href, file);
    checks.push({
      expect, ...observation, same: observation.result === "fail" && observation.observed === prObserved,
      proof: [screenshot],
    });
  }
  const verdict = checks.some(({ result }) => result === "fail") ? "FAIL" :
    checks.some(({ result }) => result === "blocked") ? "BLOCKED" : "PASS";
  return { verdict, summary: checks[0].observed, checks, proof: checks.flatMap(({ proof }) => proof) };
}

async function showTesterOnDisplay(url, generation, recordingPage = true, release = recordingPage) {
  const window = displayWindow();
  const profile = mkdtempSync(join(tmpdir(), "acceptance-screen-chrome-"));
  const browser = spawn("chromium", [
    "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
    "--no-first-run", ...window, `--user-data-dir=${profile}`, recordingPage ? new URL("/recording", url).href : url,
  ], { stdio: "ignore" });
  const exited = once(browser, "exit");
  try {
    // Give the production recorder time to capture several changing frames.
    await Promise.race([
      setTimeout(5000),
      exited.then(([code, signal]) => { throw new Error(`Display Chromium exited (${code ?? signal})`); }),
    ]);
    if (release) await waitForRelease("tester", generation);
  } finally {
    browser.kill("SIGTERM");
    try {
      await exited;
    } finally {
      rmSync(profile, { force: true, recursive: true });
    }
  }
}

function attachRecording(screenshot, recording) {
  const pending = recording + ".part";
  try {
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-nostdin", "-y", "-loop", "1", "-framerate", "10", "-i", screenshot,
      "-t", "2", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
      "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p",
      "-movflags", "+faststart", "-f", "mp4", pending,
    ], { timeout: 15_000, stdio: ["ignore", "ignore", "pipe"] });
    renameSync(pending, recording);
  } finally {
    rmSync(pending, { force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === "app-server") {
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.method === "account/read") {
      const path = join(process.env.CODEX_HOME, "auth.json");
      const login = JSON.parse(readFileSync(path, "utf8"));
      if (!login.fixture || login.tokens.refresh_token !== "fixture-refresh-token") throw new Error("Invalid fixture login");
      const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86400 })).toString("base64url");
      login.tokens.access_token = `fixture.${claims}.fixture`;
      login.last_refresh = new Date().toISOString();
      writeFileSync(path, JSON.stringify(login));
    }
    if (message.id) console.log(JSON.stringify({ id: message.id, result: {} }));
  }
} else if (args[0] === "login") {
  if (args[1] === "--device-auth") {
    const dir = join(homedir(), ".codex");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ fixture: true, last_refresh: "2000-01-01T00:00:00Z", tokens: { access_token: "fixture.eyJleHAiOjF9.fixture", refresh_token: "fixture-refresh-token", account_id: "fixture-account" } }), { mode: 0o600 });
  } else if (args[1] !== "status") {
    throw new Error("Unsupported fixture login command");
  }
  const provider = captureProfile ?? process.env.ACCEPTANCE_SANDBOX_KIND;
  console.log(provider ? `Local Codex fixture (${provider})` : "Local Codex fixture");
} else if (args[0] === "exec") {
  const output = args[args.indexOf("-o") + 1];
  if (process.env.ACCEPTANCE_SANDBOX_KIND === "fixture-macos") {
    for (let path = output; path !== dirname(path); path = dirname(path)) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Codex refuses a symlink in the output path: ${path}`);
      }
    }
  }
  const input = output === "/dev/null" ? readlinkSync("/proc/self/fd/0") : "";
  const streamedRepair = input.endsWith("/repair-prompt.txt");
  const last = streamedRepair ? join(dirname(input), "repair-last.txt") : output;
  const reply = (text) => {
    if (!streamedRepair) return writeFileSync(last, text);
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", phase: "final_answer", text } }));
    console.log(JSON.stringify({ type: "turn.completed" }));
  };
  const job = last === "/dev/null" ? "last.txt" : basename(last);
  const testerWork = () => (last === "/dev/null" ? dirname(input) : dirname(last));
  if (process.env.ACCEPTANCE_LITE_SANDBOX === "1") {
    // The local branch fixture uses the same setup and tester entry points as real Codex.
    readFileSync(0, "utf8");
    if (job === "setup-last.txt") {
      const project = join(dirname(last), "project");
      mkdirSync(project, { recursive: true });
      copyFileSync(".gespann/verify.yml", join(project, "verify.yml"));
      writeFileSync(join(project, "NOTES.md"), "The Lite demo recipe serves the checked-out branch on loopback.\n");
      writeFileSync(join(project, "CHECKS.md"), "Confirm the Lite demo shows the welcome heading.\n");
      capture(`file://${join(process.cwd(), "index.html")}`, join(project, "setup-proof.png"));
      writeFileSync(last, "Prepared the Lite demo recipe.\n");
    } else if (job === "last.txt") {
      const work = testerWork();
      const { url } = JSON.parse(readFileSync(join(work, "prepared.json"), "utf8"));
      const target = new URL(url);
      if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") throw new Error("Expected the local Lite demo URL");
      const response = await fetch(target);
      const page = await response.text();
      const heading = "Welcome from the Lite topic branch";
      const passed = response.ok && page.includes(`<h1>${heading}</h1>`);
      const out = join(dirname(work), "out");
      const proof = "lite-welcome.png";
      capture(target.href, join(out, proof));
      const summary = passed ? "The Lite demo shows the welcome heading." : "The Lite demo did not show the welcome heading.";
      const verdict = {
        verdict: passed ? "PASS" : "FAIL",
        summary,
        checks: [{ expect: `The Lite demo displays ${heading}.`, observed: summary, result: passed ? "pass" : "fail", proof: [proof] }],
        proof: [proof],
      };
      writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict) + "\n");
      writeFileSync(last, summary + "\n");
    } else {
      throw new Error(`Unsupported Lite fixture Codex job: ${job}`);
    }
    process.exit(0);
  }
  if (job === "triage-last.txt") {
    const prompt = readFileSync(0, "utf8");
    const internal = prompt.includes(`acceptance-fixture/gespann-demo PR #${preTriageSkipPr.number}.`) &&
      prompt.includes("ops/restart-dev-db.sh");
    reply(JSON.stringify(internal ? {
      decision: "skip",
      goal: "Make it easier to restart the development database.",
      summary: "Only the local database restart script changed. It has no effect on the UI or public API.",
    } : { decision: "test", goal: "Check the change on the running copy." }) + "\n");
    process.exit(0);
  }
  const openRouter = await requestOpenRouterAction(args.slice(1), job);
  if (job === "setup-last.txt") {
    const prompt = readFileSync(0, "utf8");
    await waitForRelease("setup");
    const project = join(dirname(last), "project");
    const scoped = projectChecks(prompt);
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "verify.yml"), fixtureRecipe(setupKitNames(last)));
    writeFileSync(join(project, "NOTES.md"), "The fixture recipe starts the demo branch's local HTML page.\n" + (scoped?.notes ?? ""));
    writeFileSync(join(project, "CHECKS.md"), scoped?.checks ?? "Open the demo page and confirm its fixture heading.\n");
    capture(`file://${join(process.cwd(), "index.html")}`, join(project, "setup-proof.png"));
    writeFileSync(last, "Prepared the local demo recipe.\n");
  } else if (job === "release-last.txt") {
    const prompt = readFileSync(0, "utf8");
    const out = prompt.match(/Write (.+\/release-notes\.json) as JSON:/)?.[1];
    if (!out) throw new Error("Missing release output path");
    const features = [...prompt.matchAll(/^- PR #(\d+): (.+)$/gm)].map((m) => ({ pr: Number(m[1]), title: m[2], text: "The demo page now shows a clear welcome heading.", shots: [] }));
    if (features.length !== 1 || features[0].pr !== 41) throw new Error("Unsupported fixture release features");
    const shot = prompt.match(/^    - ([^\s:]+\.(?:png|jpg|webp)): /m)?.[1];
    if (shot) features[0].shots = [{ file: shot, caption: "The welcome heading" }];
    writeFileSync(out, JSON.stringify({ title: "A clearer welcome", intro: "The demo page has a clearer welcome.", features }));
    writeFileSync(last, "done\n");
  } else if (job === "suggest-last.txt") {
    const prompt = readFileSync(0, "utf8");
    const checks = projectChecks(prompt)?.checks ?? "Open the demo page and confirm its fixture heading.\n";
    const out = prompt.match(/^Write (.+\/suggested-checks\.md):/m)?.[1];
    if (out === join(dirname(last), "suggested-checks.md")) writeFileSync(out, checks);
    writeFileSync(last, checks);
  } else if (job === "repair-last.txt") {
    const prompt = readFileSync(0, "utf8");
    const mixedData = mixedRepairSupported && prompt.includes(`The copy lacks: ${mixedDataFix}`);
    if (mixedData || (process.env.ACCEPTANCE_DATA_REPAIR === "1" && prompt.includes(`The copy lacks: ${dataRepairFix}`))) {
      const dir = join(dirname(last), "run-data");
      mkdirSync(dir, { recursive: true });
      const modeFile = join(process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR, "data-repair-mode");
      const mode = mixedData ? "success" : readOptional(modeFile) ?? "success";
      if (!mixedData) rmSync(modeFile, { force: true });
      const script = mode === "fail" ? "#!/bin/bash\necho 'Fixture data load failed' >&2\nexit 1\n" : `#!/bin/bash
set -eu
node --input-type=module -e 'import { storeRelease } from "./release-47.mjs"; storeRelease(process.env.GESPANN_WORK, "Demo 47", "published"); storeRelease(process.env.GESPANN_WORK, "Demo 48", "draft", "release-48.json");'
`;
      writeFileSync(join(dir, "data.sh"), script);
      writeFileSync(join(dir, "data.json"), JSON.stringify(mode === "empty" ? [] : [{ what: "Demo 47 published release", source: "release-47.mjs:3" }, { what: "Demo 48 draft release", source: "release-47.mjs:4" }]) + "\n");
      if (mixedData) failRestoreAfterRepair();
      reply(`Prepared ${mode} run-only data fixture.\n`);
    } else if (setupRepairSupported && prompt.includes("Stage release files")) {
      repairStartup(dirname(last), prompt);
      reply("Staged the release files from the merged commit.\n");
    } else if (setupRepairSupported && prompt.includes(`The copy lacks: ${setupFix}`)) {
      repairSetup(dirname(last), prompt.includes("suggested `recipe-patch.diff`"));
      reply("Added the release summary setup step to the demo recipe.\n");
    } else if (secondTrySupported && prompt.split("\n").includes(`  The copy lacks: ${retryFix}`)) {
      repairRetry(dirname(last));
      reply("Added a local release seed to the demo retry recipe.\n");
    } else throw new Error("Unsupported fixture repair");
  } else if (job === "last.txt") {
    const work = testerWork();
    const workLast = join(work, "last.txt");
    if (!process.env.ACCEPTANCE_CLAUDE_RUN) recordModel(workLast, args.slice(1), openRouter);
    const { url, mirror } = JSON.parse(readFileSync(join(work, "prepared.json"), "utf8"));
    const out = join(dirname(work), "out");
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error("Expected the local demo URL");
    const prompt = readFileSync(0, "utf8");
    function finishFixture(verdict) {
      writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict) + "\n");
      writeFileSync(last, verdict.summary + "\n");
      process.exit(0);
    }
    const testsPr = (number, repo) => testsDemoPr(prompt, number, repo);
    if (prompt.startsWith("You check whether failures are already on the base branch of acceptance-fixture/gespann-demo. The tester of pull request #42 ") ||
        prompt.startsWith("You show how the base branch of acceptance-fixture/gespann-demo looked before pull request #42.")) {
      finishFixture(await retestCheckoutOnBase(prompt, url, mirror, out));
    }
    // A quick check of a branch has no pull request: the prompt names the branch and carries the short rules.
    if (prompt.startsWith("You are the independent tester for branch demo-pr-42 of acceptance-fixture/gespann-demo, commit ")) {
      const expect = "The demo page displays Demo PR #42.";
      if (!prompt.includes("QUICK CHECK of branch demo-pr-42")) finishFixture(blockedFixture(expect, "The prompt lacks the rules of a quick check."));
      const answer = await fetch(url);
      const shown = answer.ok && (await answer.text()).includes("<h1>Demo PR #42</h1>");
      const screenshot = "demo-branch.png";
      capture(url, join(out, screenshot));
      const summary = shown ? "The branch shows its new heading." : "The branch does not show its new heading.";
      finishFixture({
        verdict: shown ? "PASS" : "FAIL", summary, proof: [screenshot],
        checks: [{ expect, observed: summary, result: shown ? "pass" : "fail", focus: true, proof: [screenshot] }],
      });
    }
    const quoteScenario = quoteProxySupported && quoteScenarios.find(({ number }) => testsPr(number));
    if (quoteScenario) finishFixture(await checkQuote(quoteScenario, url, work, out));
    if (requestSpeedSupported) {
      if (requestSpeedPulls.some(({ number }) => testsPr(number))) {
        finishFixture(await checkRequestSpeed(prompt, url, mirror, out));
      }
      const measuresBase = requestSpeedPulls.some(({ number }) => prompt.startsWith(
        `You measure how fast the base branch of acceptance-fixture/gespann-demo answers one request, so gespann can compare it with pull request #${number}.`,
      ));
      if (measuresBase) {
        const request = prompt.split("\n").find((line) => line.startsWith(
          `The PR's tester timed this request on the PR's copy: GET ${requestSpeedPath} (${requestSpeedWhat}).`,
        ));
        const samples = request?.match(/--expect faster --method GET -n (\d+) -c (\d+)`/);
        if (!samples) throw new Error("The base tester prompt must ask for the same release status request.");
        measureReleaseStatus(url, out, ["-n", samples[1], "-c", samples[2]]);
        finishFixture({ verdict: "SKIP", summary: "Timed the release status request on main.", checks: [], proof: [] });
      }
    }
    if (testsPr(performancePr.number)) {
      finishFixture(await checkPerformance(prompt, url, mirror, work, out));
    }
    if (mixedRepairSupported && testsPr(mixedRepairPr.number)) {
      finishFixture(await checkMixedRepair(prompt, url, out));
    } else if (setupRepairSupported && (testsPr(setupRepairPr.number) || testsPr(repoRecipeRepairPr.number) || testsPr(startupRepairPr.number))) {
      finishFixture(await checkSetupRepair(url, out));
    } else if (process.env.ACCEPTANCE_DATA_REPAIR === "1" && testsPr(47)) {
      const check = await checkRelease(url, out, "release-47.png");
      finishFixture({ verdict: check.result === "pass" ? "PASS" : "BLOCKED", summary: check.observed, checks: [check], proof: check.proof ?? [] });
    }
    const redisPr = testsPr(42, "redis-demo");
    const headingFixture = testsHeadingFixture(prompt);
    if (!headingFixture && !redisPr && !testsPr(46)) {
      finishFixture(blockedFixture("Exercise the change described by the PR.",
        "This PR has no scripted test in the local Codex fixture. Add a scenario that exercises the change or use real Codex."));
    }
    let expectedHeading = "Demo PR #42";
    if (headingFixture) {
      const expect = "Test the heading change described by the PR and lead the summary with its outcome.";
      const gap = goalPromptGap(prompt);
      if (gap) finishFixture(blockedFixture(expect, gap));
      try {
        expectedHeading = readHeadingGoal(prompt, work);
      } catch (error) {
        finishFixture(blockedFixture(expect, error.message));
      }
    }
    const response = await fetch(url);
    const page = response.ok ? await response.text() : "";
    const issuesMd = readOptional(join(work, "issues.md")) ?? "";
    const issues = [...issuesMd.matchAll(
      /^# (#\d+|[A-Z]+-\d+): [^\n]+\n\n[^\n]+\n\n(Show a Release notes link to (\/[\w-]+) on the demo home page\.)$/gm,
    )];
    const issue = issues[0];
    const demoPr = testsPr(42);
    if (testsPr(46)) {
      const signupUrl = new URL("/signup", url);
      const signup = await fetch(signupUrl);
      const closed = signup.ok && (await signup.text()).includes("<h1>Signups closed</h1>");
      const screenshot = "operator-default.png";
      capture(signupUrl.href, join(out, screenshot));
      const flagFile = join(work, "flag-changes.json");
      const candidates = existsSync(flagFile) ? JSON.parse(readFileSync(flagFile, "utf8")) : [];
      const flags = candidates.map(({ key }) => ({ flag: key, tested: false, why: "SIGNUPS_ENABLED is an installation operator setting, not a feature flag." }));
      recordOperatorPrompt(workLast, prompt, candidates);
      const summary = closed ? "Signups are closed by default as intended. The operator opt-in was not available on this copy." : "The intended default did not close signups.";
      finishFixture({ verdict: closed ? "PASS" : "FAIL", summary, checks: [{ expect: "Signups are closed by default.", observed: closed ? "The signup page shows Signups closed." : "The signup page did not show Signups closed.", result: closed ? "pass" : "fail", proof: [screenshot] }], ...(flags.length ? { flags } : {}), proof: [screenshot] });
    }

    const armed = secondTrySupported && demoPr && readOptional(retryArmed);
    const releaseUrl = new URL(retrySeedPath, url);
    const seed = demoPr && (armed || mixedRetrySupported) ? await fetch(releaseUrl) : null;
    const retryToken = armed && seed?.status === 503 && claimRetry(join(work, "..", "..", ".."));
    if (retryToken) {
      const missing = "The demo copy has no seeded release data.";
      /** @type {{expect: string, observed: string, result: string, fix?: string, proof?: string[]}[]} */
      const checks = [{ expect: releaseSeedCheck, observed: missing, result: "blocked", fix: retryFix }];
      const goals = issue ? [{ issue: issue[1], goal: issue[2], observed: missing, result: "blocked" }] : [];
      const proof = [];
      const mixed = isMixedRetry(retryToken);
      const summary = mixed ? `The demo checkout rejected the order. ${missing}` : missing;
      if (mixed) {
        const checkoutUrl = new URL("/checkout", url);
        const checkout = await fetch(checkoutUrl);
        if (!checkout.ok || !(await checkout.text()).includes("<h1>Order could not be placed</h1>")) {
          throw new Error("The fixture checkout failure page is missing");
        }
        const screenshot = "fixture-retry-checkout.png";
        capture(checkoutUrl.href, join(out, screenshot));
        proof.push(screenshot);
        checks.unshift({
          expect: checkoutExpect, observed: "The demo checkout rejected the order.",
          result: "fail", proof: [screenshot],
        });
      }
      writeFileSync(join(out, "verdict.json"), JSON.stringify({
        verdict: mixed ? "FAIL" : "BLOCKED", summary, checks, ...(goals.length ? { goals } : {}), proof,
      }) + "\n");
      writeFileSync(last, summary + "\n");
      process.exit(0);
    }
    const release = mixedRetrySupported && seed?.ok ? await seed.json() : null;
    const mixedRetest = release?.mixedRetry === true;
    const { viewports, canvas } = requestedScreens(prompt, mirror);
    const gallery = !mixedRetest && process.env.ACCEPTANCE_SCREENSHOT_GALLERY === "1" &&
      prompt.split("\n").includes("Exercise the screenshot gallery with mixed results.");
    const testMode = !mixedRetest && demoPr && readOptional(failingDemoTestFile);
    const failingDemoTest = process.env.ACCEPTANCE_COMMIT_APPROVAL === "1" && testMode === "1";
    const checkoutUrl = new URL("/checkout", url);
    let checkoutObservation;
    let preExistingReason;
    if (process.env.ACCEPTANCE_PRE_EXISTING === "1" && Object.values(checkoutModes).includes(testMode) && !gallery) {
      const base = prompt.split("\n", 1)[0].match(/merged onto base ([0-9a-f]{40})\./)?.[1];
      if (!base) throw new Error("Expected the base commit in the demo tester prompt");
      const baseCheckout = execFileSync("git", ["show", `${base}:checkout.html`], { encoding: "utf8" });
      checkoutObservation = await observeCheckout(checkoutUrl);
      if (checkoutObservation.observed !== "The demo checkout rejected the order." ||
          baseCheckout !== readFileSync("checkout.html", "utf8")) {
        throw new Error("The demo checkout must show the same failure as checkout.html on main");
      }
      preExistingReason = "On main, checkout.html shows the same order rejection on line 4. PR #42 does not touch checkout.";
    }
    const generation = appGeneration();
    const smokePlan = demoPr ? testerSmokePlan(prompt) : null;
    if (smokePlan) recordCiPrompt(workLast, smokePlan);
    const ownedDisplay = captureProfile === "docker" ||
      (captureProfile === "ssh" && process.env.DISPLAY &&
        readOptional(join(homedir(), ".gespann-display"))?.trim() === process.env.DISPLAY);
    if (demoPr && page.includes('<style id="batch-resize">')) {
      if (!ownedDisplay || mirror || viewports.length || !displayWindow().includes("--window-size=1920,1080")) {
        finishFixture(blockedFixture("Record the desktop and phone in one batch.", "Use the default SSH fixture with no screen sizes selected."));
      }
      const plan = {
        setup: [{ action: "goto", url: "/" }],
        checks: ["desktop", "phone"].map((id) => ({
          id, focus: true, expect: `The ${id} page displays ${expectedHeading}.`,
          steps: [
            ...(id === "phone" ? [{ action: "resize", width: 390, height: 844 }] : []),
            { action: "wait", ms: 2000 },
          ],
          assert: [{ selector: "h1", equals: expectedHeading }],
          shot: `${id}.png`,
        })),
      };
      const batch = spawnSync("gespann", ["batch", work, out, "--url", url, "--viewport", "1440x900"], {
        input: JSON.stringify(plan), encoding: "utf8", timeout: 60000,
      });
      if (batch.error || !batch.stdout) throw batch.error ?? new Error(batch.stderr);
      const report = JSON.parse(batch.stdout);
      if (report.setupError || report.checks.some((check) => !check.shotOk)) {
        finishFixture(blockedFixture("Capture both batch screenshots.", report.setupError ?? "Batch could not save both screenshots."));
      }
      const checks = report.checks.map(({ id, expect, result, observed, shot, shotOk }) => ({
        id, expect, result, observed, focus: true, proof: shotOk ? [shot] : [],
      }));
      await waitForRelease("tester", generation);
      finishFixture({
        verdict: report.ok ? "PASS" : "FAIL", checks, proof: checks.flatMap((check) => check.proof),
        summary: report.ok ? "The new heading appears on desktop and phone." : "The heading check failed during the resize test.",
      });
    }
    let display = "";
    if (viewports.length && captureProfile === "ssh" && ownedDisplay) {
      const info = execFileSync("xdpyinfo", [], { encoding: "utf8", timeout: 5000 });
      const [, width, height] = info.match(/dimensions:\s+(\d+)x(\d+) pixels/);
      display = ` The private SSH Xvfb display (${process.env.DISPLAY}) measured ${width} × ${height}.`;
    }
    const checks = [];
    const headings = [];
    for (const viewport of viewports.length && !canvas ? viewports : [null]) {
      const label = viewport ? `[${viewport.label}] ` : "";
      const suffix = canvas ? "-mirror" : viewport ? `-${viewport.slug}` : "";
      const screenshot = `demo-pr-42-server-${generation}${suffix}.png`;
      const takeProof = (pageUrl, name) => {
        const file = join(out, name);
        if (canvas) return captureMirror(mirror, new URL(pageUrl).pathname, file, canvas, viewports, ownedDisplay && existsSync("/app/dist/verify/sizes.js"));
        if (viewport) return captureViewport(pageUrl, file, viewport);
        return capture(pageUrl, file);
      };
      let passed;
      let observed;
      if (canvas) {
        const mirroredHeadings = await takeProof(url, screenshot);
        const missing = viewports.filter((_, index) => mirroredHeadings[index] !== expectedHeading);
        passed = missing.length === 0;
        observed = passed
          ? `The demo PR shows its new heading at ${viewports.map(({ label }) => label).join(" and ")} in the mirror.`
          : `[${missing.map(({ label }) => label).join(", ")}] The demo PR heading was missing.`;
      } else {
        passed = viewport
          ? await takeProof(url, screenshot) === expectedHeading
          : page.includes(`<h1>${expectedHeading}</h1>`);
        if (!viewport && passed) capture(url, join(out, screenshot));
        observed = passed ? "The demo PR shows its new heading." : "The demo PR heading was missing.";
      }
      const heading = {
        expect: `${label}The demo page displays ${expectedHeading}.`,
        observed: observed + display,
        result: passed ? "pass" : "fail",
        proof: canvas || viewport || passed ? [screenshot] : [],
        // Before and after: gespann takes the same view on main and shows it next to this one.
        ...(passed && testMode === beforeAfterMode ? { focus: true, compare: true } : {}),
        // The focused checkout failure needs a passed focus check beside it, or the change was never shown.
        ...(passed && testMode === checkoutModes.focus ? { focus: true } : {}),
      };
      headings.push(heading);
      checks.push(heading);
      if (passed && headings.length === 1 && !captureProfile && process.env.ACCEPTANCE_RECORDING === "1") {
        attachRecording(join(out, screenshot), join(out, "recording.mp4"));
        heading.proof.push("recording.mp4");
      }
      if (passed && (gallery || preExistingReason)) {
        const checkout = `fixture-checkout-server-${generation}${suffix}.png`;
        await takeProof(checkoutUrl.href, checkout);
        checks.push({
          expect: `${label}${checkoutExpect}`,
          ...(checkoutObservation ?? { observed: "The demo checkout rejected the order.", result: "fail" }),
          proof: [checkout],
          ...(preExistingReason ? { pre_existing: preExistingReason } : {}),
          ...(preExistingReason && testMode === checkoutModes.focus ? { focus: true } : {}),
        });
        if (gallery) {
          const delivery = `fixture-delivery-server-${generation}${suffix}.png`;
          await takeProof(new URL("/delivery", url).href, delivery);
          checks.push({
            expect: `${label}Delivery shows an estimate for the address.`,
            observed: "The demo delivery service returned no quote.",
            result: "blocked",
            proof: [delivery],
          });
        }
      }
    }
    if (redisPr) {
      const readyBeforeSetup = readOptional(join(work, "run.log"))?.includes("Redis answered through REDIS_URL before the demo site started");
      checks.push({
        expect: "Redis responds through REDIS_URL during setup.",
        observed: readyBeforeSetup ? "The setup probe got PONG through REDIS_URL before the demo site started." : "The run has no successful Redis setup probe.",
        result: readyBeforeSetup ? "pass" : "fail",
        proof: [],
      });
    }
    let seededReleaseCheck;
    let flagVerdicts;
    const flagFile = join(work, "flag-changes.json");
    if (mixedRetest) {
      const screenshot = "fixture-retry-release-seed.png";
      const seeded = release.release === "Demo PR #42";
      capture(releaseUrl.href, join(out, screenshot));
      seededReleaseCheck = {
        expect: releaseSeedCheck,
        observed: seeded ? "The repaired copy serves seeded release data for Demo PR #42." : "The release data is incorrect.",
        result: seeded ? "pass" : "fail", proof: [screenshot],
      };
      checks.push(seededReleaseCheck);
    }
    let releaseNotesCheck;
    if (failingDemoTest) {
      const found = hasReleaseNotesLink(page, "/release-notes");
      releaseNotesCheck = {
        expect: "The demo home page displays a Release notes link.",
        observed: found ? "The demo home page links to /release-notes." : "The demo home page has no Release notes link.",
        result: found ? "pass" : "fail",
        proof: headings[0].proof.slice(0, 1),
      };
      checks.push(releaseNotesCheck);
    }
    // Older revisions do not understand focus checks or make change clips.
    const focused = demoPr && ownedDisplay && headings[0].result === "pass" &&
      prompt.includes('Add "focus": true to the checks');
    /** @type {{expect: string, result: string | null, observed?: string}[]} */
    const smokeProgress = smokePlan?.planned.map(({ check }) => ({ expect: check, result: null })) ?? [];
    const progressChecks = [{ expect: headings[0].expect, result: null, focus: true }, ...smokeProgress];
    const writeProgress = (now) => {
      const input = JSON.stringify({ checks: progressChecks, now });
      // As the prompt asks. The clips are cut by the times this command notes.
      execFileSync("gespann", ["progress", work], { input, timeout: 15_000 });
    };
    const progress = (result, observed) => {
      progressChecks[0] = { expect: headings[0].expect, result, focus: true, ...(observed ? { observed } : {}) };
      writeProgress("Checking the demo heading");
    };
    const stateProgress = focused && prompt.includes('mark them "state"');
    if (smokePlan) writeProgress("Checking the demo change");
    // The timer page shows that the recorder runs. The focus check then shows what it checks.
    if (focused && !canvas) await showTesterOnDisplay(url, generation, true, false);
    if (focused) progress("running");
    if (headings.some((check) => check.result === "pass") && ownedDisplay) await showTesterOnDisplay(canvas ? mirror : url, generation, !canvas && !focused, !canvas);
    else await waitForRelease("tester", generation);
    if (focused || smokePlan) progress(headings[0].result, headings[0].observed);
    if ((demoPr || redisPr) && existsSync(flagFile) && JSON.parse(readFileSync(flagFile, "utf8")).some((flag) => flag.key === "new-welcome")) {
      flagVerdicts = [{ flag: "new-welcome", tested: true, how: "Switched the local /flags admin page off and on." }];
      for (const state of ["off", "on"]) {
        const expected = state === "off" ? "Welcome to the demo." : "Welcome to the new demo experience!";
        const live = { expect: `[new-welcome ${state}] ${expected}`, result: "running", focus: true, state };
        if (stateProgress) { progressChecks.push(live); writeProgress(`Checking new-welcome ${state}`); }
        const switched = await fetch(new URL(`/flags?state=${state}`, url));
        if (!switched.ok) throw new Error(`Cannot switch demo flag ${state}`);
        const profile = mkdtempSync(join(tmpdir(), "acceptance-flag-chrome-"));
        let dom;
        try {
          dom = execFileSync("chromium", ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", `--user-data-dir=${profile}`, "--dump-dom", url], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"] });
        } finally { rmSync(profile, { recursive: true, force: true }); }
        if (stateProgress) await showTesterOnDisplay(url, generation, false);
        const passed = dom.includes(`<p id="welcome">${expected}</p>`);
        const screenshot = `demo-new-welcome-${state}.png`;
        capture(url, join(out, screenshot));
        if (stateProgress) {
          live.result = passed ? "pass" : "fail";
          live.observed = passed ? `The page shows ${expected}` : `The expected ${state} welcome was missing.`;
          writeProgress(`Checked new-welcome ${state}`);
          await setTimeout(3000);
        }
        checks.push({ expect: `[new-welcome ${state}] ${expected}`, observed: passed ? `The page shows ${expected}` : `The expected ${state} welcome was missing.`, result: passed ? "pass" : "fail", flag: "new-welcome", state, proof: [screenshot] });
      }
      await fetch(new URL("/flags?state=off", url));
    }
    for (const [index, flow] of (smokePlan?.planned ?? []).entries()) {
      const live = smokeProgress[index];
      live.result = "running";
      writeProgress(`Checking ${flow.name.toLowerCase()}`);
      const { target, ok } = await visitSmoke(flow, url);
      const proof = [];
      if (flow.id !== "sign-in") {
        const screenshot = `demo-smoke-${flow.id}.png`;
        capture(target.href, join(out, screenshot));
        proof.push(screenshot);
      }
      live.result = ok ? "pass" : "fail";
      live.observed = ok ? `The page shows ${flow.title}.` : `The expected ${flow.title} page was missing.`;
      checks.push({ ...live, proof });
      writeProgress(`Checked ${flow.name.toLowerCase()}`);
    }
    const goals = issues.map(([, ref, description, target]) => {
      const met = hasReleaseNotesLink(page, target);
      const goal = {
        issue: ref,
        goal: description,
        observed: met ? `The demo page links to ${target}.` : `The demo page has no Release notes link to ${target}.`,
        result: !response.ok ? "blocked" : met ? "met" : "missed",
        proof: headings[0].proof.slice(0, 1),
      };
      if (!response.ok) goal.observed = `The demo page returned HTTP ${response.status}.`;
      return goal;
    });
    const cloudContext = issuesMd.split(/^---$/m).find((section) => section.trimStart().startsWith(`# ${cloudIssue}: `));
    if (cloudContext) {
      const requirement = cloudContext.match(/^- Immediately below the heading, show the sentence “([^”]+)”$/m)?.[1];
      const accessError = cloudContext.match(/^\(gespann could not read this page: Confluence 403: ([^;)]+)/m)?.[1];
      const paragraph = page.match(/<\/h1>\s*<p>([^<]*)<\/p>/)?.[1];
      const met = Boolean(requirement && paragraph === requirement);
      const observed = requirement
        ? `The Confluence spec requires “${requirement}” directly below the heading. The demo ${met ? "shows" : "is missing"} that sentence there.`
        : "The linked Confluence spec requirement was missing from the tester context.";
      const proof = headings[0].proof.slice(0, 1);
      goals.push({
        issue: cloudIssue,
        goal: requirement ? `Show “${requirement}” immediately below the heading.` : "Follow the linked Confluence acceptance spec.",
        observed,
        result: met ? "met" : "missed",
        proof,
      });
      checks.push({
        expect: "The tester receives the linked Confluence spec and continues after the restricted page returns 403.",
        observed: `${observed} ${accessError ? `The second page returned Confluence 403: ${accessError}.` : "The expected Confluence 403 was missing from the tester context."}`,
        result: requirement && accessError ? "pass" : "fail",
        proof,
      });
    }
    let summary = gallery && headings.some((check) => check.result === "pass")
      ? "Screenshot fixture with a passing heading check, a failed checkout check, and a blocked delivery check."
      : viewports.length
        ? `Checked the demo heading at ${viewports.map(({ label }) => label).join(" and ")}.`
        : headings[0].observed;
    if (seededReleaseCheck) summary += ` ${seededReleaseCheck.observed}`;
    if (releaseNotesCheck) summary += ` ${releaseNotesCheck.observed}`;
    if (preExistingReason) summary += ` ${checkoutObservation.observed}`;
    for (const goal of goals) summary += ` ${goal.observed}`;
    if (smokePlan) summary += smokePlan.summary;
    if (demoPr) {
      summary = headings.every(({ result }) => result === "pass")
        ? "The demo page shows the updated heading."
        : "The demo page did not show the updated heading at every tested size.";
      const otherFailure = checks.find((check) => check.result === "fail" && !headings.includes(check));
      const missedGoal = goals.find(({ result }) => result === "missed");
      if (missedGoal || otherFailure) summary += ` ${(missedGoal ?? otherFailure).observed}`;
    }
    const referenceFile = join(work, "references.json");
    const references = existsSync(referenceFile) ? JSON.parse(readFileSync(referenceFile, "utf8")).map((ref) => {
      if (!existsSync(join(work, "references", ref.file))) throw new Error(`Missing fixture reference ${ref.file}`);
      if (ref.alt === "Expected demo page") {
        const screenshot = "fixture-reference-copy.png";
        capture(url, join(out, screenshot));
        const comparison = spawnSync("ffmpeg", ["-hide_banner", "-i", join(work, "references", ref.file), "-i", join(out, screenshot), "-lavfi", "ssim", "-f", "null", "-"], { encoding: "utf8" });
        const score = Number(comparison.stderr?.match(/All:([0-9.]+)/)?.[1]);
        if (comparison.status !== 0 || !Number.isFinite(score)) throw new Error("Cannot compare fixture target with the screenshot");
        const matched = response.ok && page.includes("<h1>Demo PR #42</h1>") && page.includes("A local page exercised by the gespann worker.") && score >= 0.99;
        return { image: ref.file, target: true, why: "The expected design shows the intended demo page.", observed: matched ? `The copy matches the expected demo page (image similarity ${score.toFixed(3)}).` : `The copy differs from the expected demo page (image similarity ${score.toFixed(3)}).`, result: matched ? "met" : "missed", proof: [screenshot] };
      }
      if (ref.alt === "Old unrelated setup screen") return { image: ref.file, target: false, why: "The before image shows an old setup screen, not the intended result." };
      throw new Error(`Unknown fixture reference: ${ref.alt}`);
    }) : [];
    // The words that open the run page, on revisions whose tester writes them. Each change names its checks by ID.
    let story = {};
    if (demoPr && prompt.includes('"headline"')) {
      const named = /** @type {Record<string, unknown>[]} */ (checks);
      named.forEach((check, i) => { check.id ??= `check-${i + 1}`; });
      const ids = (/** @type {object[]} */ list) => named.filter((check) => list.includes(check)).map((check) => check.id);
      const states = named.filter((check) => check.flag);
      const ok = headings.every(({ result }) => result === "pass");
      story = {
        headline: "The demo page now says which pull request it shows",
        lead: ok ? "Before, its heading was the same on every branch." : "The new heading does not show.",
        changes: [
          { title: ok ? "The heading names the pull request" : "The heading does not name the pull request", detail: headings[0].observed, checks: ids(headings) },
          ...(states.length ? [{ title: "The new welcome text waits behind its flag", checks: ids(states) }] : []),
        ],
      };
    }
    const verdict = {
      ...story,
      verdict: references.some((ref) => ref.target && ref.result === "missed") || goals.some((goal) => goal.result === "missed") || checks.some((check) => check.result === "fail") ? "FAIL" : "PASS",
      summary,
      checks,
      ...(flagVerdicts ? { flags: flagVerdicts } : {}),
      ...(goals.length ? { goals } : {}),
      ...(references.length ? { references } : {}),
      proof: checks.flatMap((check) => check.proof),
    };
    writeFileSync(join(out, "verdict.json"), JSON.stringify(verdict) + "\n");
    writeFileSync(last, summary + "\n");
  } else {
    throw new Error(`Unsupported fixture Codex job: ${job}`);
  }
} else {
  throw new Error("Unsupported fixture Codex command");
}
