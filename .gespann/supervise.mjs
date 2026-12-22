import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { startOpenRouterFixture } from "./openrouter-fixture.mjs";
import { quoteProxySupported, startQuoteProvider } from "./fixture-quote.mjs";
import { forkEndpointAvailable, forkEndpointEnv } from "./fixture-fork-endpoint.mjs";
import { startSandboxFixture } from "./sandbox-fixture.mjs";
import { isMixedRetry, mixedRetryPrefix, mixedRetrySupported, retryArmed, retryHold, retryPaused } from "./fixture-retry.mjs";
import { armWriteFailure, clearWriteFailure, initializeWriteFailure, isWriteFailure } from "./fixture-write-failure.mjs";
import { decideValidation, mixedRepairSupported, pausedValidations, restoreFailureFile, setupRepairSupported } from "./fixture-repair.mjs";
import { generationFile, pausedJobFile, readOptional, releaseFile, sharedDisplayOnlyFile } from "./restart-state.mjs";
import { startWebhookReceiver, webhookCapturesPath } from "./webhook-fixture.mjs";

const appSocket = "/transport/app.sock";
const controlSocket = "/transport/restart.sock";
const controlPath = "/fixture/restart";
const origin = new URL(process.env.ACCEPTANCE_URL).origin;
const allowlistSupported = process.env.ACCEPTANCE_ALLOWLIST === "1";
const dataRepairSupported = process.env.ACCEPTANCE_DATA_REPAIR === "1";
const dataRepairMode = join(process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR, "data-repair-mode");
const secondTrySupported = process.env.ACCEPTANCE_SECOND_TRY === "1";
const captureProfile = process.env.ACCEPTANCE_CAPTURE_PROFILE;
const external = process.env.WORKER === "external";
const sshForksSupported = external && process.env.SANDBOX_PROVIDER === "ssh" && process.env.ACCEPTANCE_SSH_FORKS === "1";
let sshAllowForks = false;
let sharedEndpoint = null;
const forkEndpointSupported = forkEndpointAvailable(process.env);
const silentPrepareFile = join(process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR, "fixture-prepare-failure");
const silentPrepareSupported = process.env.ACCEPTANCE_SILENT_PREPARE === "1" && external;
const sessionSecret = "gespann-acceptance-fixture-session-secret";
const mailSupported = existsSync("/app/dist/server/mail.js");
const webhookSupported = existsSync("/app/dist/server/webhooks.js");
let webhookReceiver;
let webhookAllowPrivate = false;
let mailStalled = false;
let generation = 0;
let hold = false;
let ready = false;
let recovery = false;
let restarting = false;
let allowedUsers;
let startupFailure;
let writeFailure = "off";
let proofCleanup;
const fixtureDb = process.env.DATABASE_PATH ?? join(process.env.DATA_DIR, "gespann.sqlite");
let app;
let orchestrator;
let orchestratorGeneration = 0;
let orchestratorReady = false;
let orchestratorRestarting = false;
let orchestratorFailure;

// A held external job belongs to the fixture, so its release survives both service restarts.
const jobGeneration = () => external ? 1 : generation;

const escapeHtml = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function updateRelease() {
  if (hold) rmSync(releaseFile, { force: true });
  else {
    const temp = releaseFile + ".tmp";
    writeFileSync(temp, String(jobGeneration()));
    renameSync(temp, releaseFile);
  }
}

function startApp() {
  ready = false;
  startupFailure = undefined;
  if (!external) rmSync(pausedJobFile(generation), { force: true });
  generation++;
  rmSync(appSocket, { force: true });
  updateRelease();
  writeFileSync(generationFile, String(jobGeneration()));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, SESSION_SECRET: sessionSecret, ACCEPTANCE_APP_GENERATION: String(jobGeneration()) };
  if (webhookAllowPrivate) env.WEBHOOK_ALLOW_PRIVATE = "1";
  else delete env.WEBHOOK_ALLOW_PRIVATE;
  if (webhookReceiver) env.ACCEPTANCE_WEBHOOK_URL = webhookReceiver.url;
  if (allowedUsers === undefined) delete env.ALLOWED_USERS;
  else env.ALLOWED_USERS = allowedUsers;
  const child = fork(join(import.meta.dirname, "serve.mjs"), [], { env, stdio: ["inherit", "inherit", "pipe", "ipc"] });
  app = child;
  let startupLog = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    if (app === child && !ready && startupLog.length < 4096) startupLog += chunk.slice(0, 4096 - startupLog.length);
  });
  child.stderr.pipe(process.stderr, { end: false });
  child.on("message", (message) => {
    if (app !== child || restarting || !message || typeof message !== "object" || !("type" in message) || message.type !== "ready") return;
    ready = true;
    recovery = "recovery" in message && message.recovery === true;
    if (external && !orchestratorGeneration) startOrchestrator();
  });
  child.once("exit", () => {
    if (restarting) {
      restarting = false;
      startApp();
    }
  });
  child.once("close", (code, signal) => {
    if (app !== child) return;
    app = undefined;
    const exit = code === null ? `signal ${signal}` : `exit code ${code}`;
    console.error(`Acceptance app exited (${exit})`);
    if (allowlistSupported && generation > 1 && !ready) {
      const error = startupLog.match(/^\w*Error: .+$/m)?.[0];
      startupFailure = { exit, error };
      return;
    }
    process.exit(1);
  });
}

function restartApp() {
  if (app) {
    ready = false;
    restarting = true;
    // Sandbox commands outlive the app, as on a real deploy.
    app.kill("SIGKILL");
  } else {
    startApp();
  }
}

function startOrchestrator() {
  orchestratorGeneration++;
  orchestratorReady = false;
  orchestratorFailure = undefined;
  const env = {
    ...process.env,
    SESSION_SECRET: sessionSecret,
    BASE_URL: origin.replace("http:", "https:"),
    UI_URL: `http://127.0.0.1:${process.env.PORT ?? 3000}`,
    SSH_ALLOW_FORKS: sshAllowForks ? "1" : "0",
    ...sharedEndpoint,
    // Grok sign-ins refresh at the app's fake xAI token endpoint (serve.mjs), never at xAI.
    XAI_TOKEN_URL: `http://127.0.0.1:${process.env.PORT ?? 3000}/fixture/xai/token`,
  };
  const child = spawn("/usr/local/bin/gespann-orchestrator", [], { env, stdio: ["inherit", "pipe", "inherit"] });
  child.stdout.pipe(process.stdout, { end: false });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (writeFailure !== "armed" || !isWriteFailure(line)) return;
    writeFailure = "restoring writes";
    void clearWriteFailure(fixtureDb).then(() => {
      writeFailure = "failed once; writes restored";
    }).catch((error) => {
      writeFailure = "armed";
      console.error("Could not clear the fixture write failure", error);
    });
  });
  orchestrator = child;
  child.on("error", (error) => console.error(error));
  child.once("close", (code, signal) => {
    orchestrator = undefined;
    orchestratorReady = false;
    if (orchestratorRestarting) {
      orchestratorRestarting = false;
      startOrchestrator();
    } else {
      orchestratorFailure = code === null ? `signal ${signal}` : `exit code ${code}`;
      console.error(`Acceptance orchestrator exited (${orchestratorFailure})`);
    }
  });
  void waitForOrchestrator(child);
}

async function waitForOrchestrator(child) {
  const health = `http://127.0.0.1:${process.env.HEALTH_PORT ?? 3001}/healthz`;
  while (orchestrator === child && !orchestratorRestarting) {
    const response = await fetch(health, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok && orchestrator === child && !orchestratorRestarting) {
      orchestratorReady = true;
      return;
    }
    await setTimeout(200);
  }
}

function controls(response) {
  const paused = hold && readOptional(pausedJobFile(jobGeneration()));
  let status = `The app server is starting (start ${generation}).`;
  if (ready) status = `App server is ready (start ${generation}).`;
  if (startupFailure) status = `App server failed to start (start ${generation}, ${startupFailure.exit}).`;
  let orchestratorStatus = `The orchestrator is starting (start ${orchestratorGeneration}).`;
  if (orchestratorReady) orchestratorStatus = `Orchestrator is ready (start ${orchestratorGeneration}).`;
  if (orchestratorRestarting) orchestratorStatus = "The orchestrator is restarting.";
  if (orchestratorFailure) orchestratorStatus = `Orchestrator stopped (start ${orchestratorGeneration}, ${orchestratorFailure}).`;
  const form = (action, label) => `<form method="post" action="${controlPath}?action=${action}">
    <button type="submit">${label}</button></form>`;
  const pausedStatus = paused === "setup" ? "Setup is paused." : paused === "tester" ? "PR #42 tester is paused after capturing proof." : "Waiting for a setup job or PR #42 tester to pause.";
  const retryIsArmed = secondTrySupported && readOptional(retryArmed);
  const retryToken = secondTrySupported && readOptional(retryHold);
  const retryIsPaused = retryToken && readOptional(retryPaused) === retryToken;
  const validations = setupRepairSupported && ready ? pausedValidations() : [];
  const refresh = (!startupFailure && !ready) || (external && !orchestratorReady && !orchestratorFailure && !startupFailure) ||
    ((ready || external) && hold && !paused) || retryIsArmed || (retryToken && !retryIsPaused) || (proofCleanup && proofCleanup.state !== "off");
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acceptance restart controls</title>
    ${refresh ? '<meta http-equiv="refresh" content="2">' : ""}
    <style>body{font:16px system-ui;line-height:1.5;max-width:48rem;margin:3rem auto;padding:0 1rem}
    form{display:inline-block;margin:0 0.75rem 0.75rem 0}button,input{font:inherit;padding:0.35rem 0.7rem}</style>
    <main><h1>Acceptance restart controls</h1><p>${status}</p>
    ${startupFailure?.error ? `<p role="alert">${escapeHtml(startupFailure.error)}</p>` : ""}
    ${webhookReceiver ? `<section><h2>Project webhooks</h2>
      <p>WEBHOOK_ALLOW_PRIVATE is ${webhookAllowPrivate ? "<code>1</code>" : "unset"}.</p>
      <p>Receiver URL for Project Setup <code>${webhookReceiver.url}</code>. <a href="${webhookCapturesPath}">Inspect captured deliveries</a>.</p>
      ${ready ? form(webhookAllowPrivate ? "webhook-private-off" : "webhook-private-on",
        webhookAllowPrivate ? "Restart with WEBHOOK_ALLOW_PRIVATE unset" : "Restart with WEBHOOK_ALLOW_PRIVATE=1") : ""}
      </section>` : ""}
    ${allowlistSupported ? `<section><h2>GitHub sign-in</h2>
      <p>ALLOWED_USERS is ${allowedUsers === undefined ? "unset" : `<code>${escapeHtml(JSON.stringify(allowedUsers))}</code>`}.</p>
      ${ready || startupFailure ? `<p>Enter a comma-separated list of GitHub logins. An empty field sets ALLOWED_USERS to an empty string.</p>
        <form method="post" action="${controlPath}?action=set-allowlist">
          <label>ALLOWED_USERS <input name="allowed_users" size="32" value="${escapeHtml(allowedUsers ?? "")}"></label>
          <button type="submit">Restart with this value</button>
        </form>
        ${form("unset-allowlist", "Restart with ALLOWED_USERS unset")}` : ""}
      </section>` : "<p>GitHub allowlist checks are skipped on this revision.</p>"}
    ${external ? `<section><h2>External worker</h2><p>${orchestratorStatus}</p>
      <p>Hold jobs before testing PR #42. Once the tester pauses, restart the app server, then restart the orchestrator and continue jobs.</p>
      <p>${hold ? pausedStatus : "Jobs run without pausing."}</p>
      ${form(hold ? "continue" : "hold", hold ? "Continue jobs" : "Hold jobs")}
      ${ready ? form("restart", "Restart app server") : ""}
      ${orchestratorReady || orchestratorFailure ? form("restart-orchestrator", "Restart orchestrator") : ""}
      ${forkEndpointSupported ? `<p>Shared Codex endpoint key is ${sharedEndpoint ? "on" : "off"}.</p>
      ${orchestratorReady || orchestratorFailure ? form(sharedEndpoint ? "fork-endpoint-off" : "fork-endpoint-on",
        sharedEndpoint ? "Restart worker without the fixture endpoint key" : "Restart worker with a fixture endpoint key") : ""}` : ""}
      ${sshForksSupported ? `<p>SSH_ALLOW_FORKS is ${sshAllowForks ? "on" : "off"}.</p>
      ${orchestratorReady || orchestratorFailure ? form(sshAllowForks ? "ssh-forks-off" : "ssh-forks-on", sshAllowForks ? "Restart orchestrator with SSH_ALLOW_FORKS off" : "Restart orchestrator with SSH_ALLOW_FORKS=1") : ""}` : ""}
      </section>` : ready && recovery ? `<p>Hold jobs before starting setup or PR #42 in another tab. Restart the app once the job pauses.
      The worker can take about a minute to retry. Leave jobs held for another interruption,
      or continue jobs to let the next attempt finish.</p>
      <p>${hold ? pausedStatus : "Jobs run without pausing."}</p>
      ${form(hold ? "continue" : "hold", hold ? "Continue jobs" : "Hold jobs")}
      ${form("restart", "Restart app server")}`
      : ready ? "<p>Job recovery checks are skipped on this revision because the worker has no job recovery.</p>" : ""}
    ${dataRepairSupported && ready ? `<section><h2>PR #47 run-only data repair</h2>
      <p>Next repair: ${readOptional(dataRepairMode) ?? "success"}. Test PR #47 from Runs. Each choice applies to the next repair, then resets to success.</p>
      ${form("data-success", "Use successful data script")}
      ${form("data-fail", "Use failing data script")}
      ${form("data-empty", "Use empty data listing")}
      <p><a href="/fixture/github/acceptance-fixture/gespann-demo/pull/47">Pull request #47</a> · <a href="/projects/1/runs">Demo project runs</a></p></section>` : ""}
    ${proofCleanup && ready ? `<section><h2>Proof cleanup</h2>
      <p>${proofCleanup.state === "paused" ? "Proof cleanup is paused. Open the current run’s GitHub check and screenshot before releasing cleanup."
        : proofCleanup.state === "armed" ? "Waiting for the next run to start proof cleanup." : "Proof cleanup runs normally."}</p>
      ${proofCleanup.state === "off" ? form("hold-proof-cleanup", "Hold next proof cleanup") : form("release-proof-cleanup", "Release proof cleanup")}
      <p><a href="/projects/1/runs">Demo project runs</a> · <a href="/fixture/github/acceptance-fixture/gespann-demo/pull/42">Pull request #42</a></p></section>` : ""}
    ${external && ready ? `<section><h2>Transient database write failure</h2>
      <p>Demo PR #42 job completion write: ${writeFailure}.</p>
      ${form("arm-write-failure", "Fail the next PR #42 job completion write")}
      ${form("clear-write-failure", "Clear database write failure")}</section>` : ""}
    ${mixedRepairSupported && ready ? `<section><h2>PR #51 blocked-only retest</h2>
      ${external && !process.env.CODEX_AUTH_JSON ? `<p>Restore failure: ${readOptional(restoreFailureFile) ? "armed" : "off"}.</p>
      ${form("arm-restore-failure", "Fail the next PR #51 repair restore")}
      ${form("clear-restore-failure", "Clear repair restore failure")}` : ""}
      <p>Test PR #51 from Runs for the passing release overview, failing checkout, and blocked release records. The data repair supplies the missing records for the retest.</p>
      <p><a href="/fixture/github/acceptance-fixture/gespann-demo/pull/51">Pull request #51</a> · <a href="/projects/1/runs">Demo project runs</a></p></section>` : ""}
    ${setupRepairSupported && ready ? `<section><h2>PR #52 setup repair</h2>
      ${validations.length ? validations.map((id) => `<p>Base validation is paused after the release summary retest. Check the published result and the project recipe, then choose a validation result.</p>
        ${form(`setup-validation-pass&amp;id=${escapeHtml(id)}`, "Pass base validation")}
        ${form(`setup-validation-fail&amp;id=${escapeHtml(id)}`, "Fail base validation")}`).join("") : "<p>Test PR #52 from Runs. Reload this page after the retest publishes to choose the base validation result.</p>"}
      <p><a href="/fixture/github/acceptance-fixture/gespann-demo/pull/52">Pull request #52</a> · <a href="/fixture/github/acceptance-fixture/gespann-demo/pull/56">Pull request #56 (repository recipe)</a> · <a href="/projects/1/runs">Demo project runs</a> · <a href="/projects/1/setup">Project Setup</a></p></section>` : ""}
    ${secondTrySupported && ready ? `<section><h2>PR #42 second try</h2>
      <p>${isMixedRetry(retryToken) ? "The mixed FAIL fixture is preparing the automatic retest."
        : retryIsPaused ? "The second Copy up is paused." : retryToken ? "Waiting for the second Copy up to pause."
        : isMixedRetry(retryIsArmed) ? "Mixed FAIL and retest armed. Start demo PR #42 from the project's Runs page."
        : retryIsArmed ? "Armed. Start demo PR #42 from the project's Runs page." : "Arm the next demo PR #42 test to block once and pause its second Copy up."}</p>
      ${retryToken ? (isMixedRetry(retryToken) ? "" : form("continue-second-try", "Continue second try"))
        : retryIsArmed ? form("continue-second-try", "Disarm PR #42 second try")
          : form("arm-second-try", "Arm PR #42 second try")}
      ${mixedRetrySupported && !retryToken && !retryIsArmed ? form("arm-mixed-retry", "Arm PR #42 mixed FAIL and retest") : ""}
      <p><a href="/projects/1/runs">Demo project runs</a></p>
      </section>` : ""}
    ${silentPrepareSupported ? `<section><h2>Recipe check failures</h2>
      <p>${readOptional(silentPrepareFile) ? `Armed: ${escapeHtml(readOptional(silentPrepareFile))}. Rerun extra-demo Setup.` : "Arm a one-shot failure, then rerun extra-demo Setup."}</p>
      ${form("prepare-exit", "Arm silent exit")}${form("prepare-lost", "Arm lost process")}${form("prepare-clear", "Clear recipe check failure")}</section>` : ""}
    ${mailSupported ? `<section><h2>SMTP fixture</h2>
      <p>${mailStalled ? "New SMTP connections are accepted without a greeting." : "SMTP responds normally."}</p>
      ${form(mailStalled ? "smtp-normal" : "smtp-stall", mailStalled ? "Restore SMTP responses" : "Stall SMTP connections")}
      </section>` : ""}
    ${captureProfile === "ssh" ? `<section><h2>SSH display isolation</h2>
      <p>${readOptional(sharedDisplayOnlyFile) ? "Runs can see only the shared SSH host display." : "Runs get their own Xvfb display."}</p>
      ${form("ssh-shared-display", "Use only the shared SSH display")}
      ${form("ssh-sandbox-display", "Use the sandbox display")}
      </section>` : ""}
    <p><a href="/">Open gespann</a> · <a href="/fixture/profiles">Acceptance profiles</a>${process.env.ACCEPTANCE_LITE === "1" ? ' · <a href="/fixture/profiles?profile=lite">Switch to Lite</a>' : ""}</p></main></html>`);
}

rmSync(controlSocket, { force: true });
if (external) await initializeWriteFailure(fixtureDb);

createServer(async (request, response) => {
  const url = new URL(request.url, origin);
  const action = url.searchParams.get("action");
  if (url.pathname === webhookCapturesPath) {
    if (!webhookReceiver) response.writeHead(404).end();
    else if (request.method !== "GET") response.writeHead(405, { Allow: "GET" }).end();
    else webhookReceiver.inspect(response);
  } else if (url.pathname !== controlPath) {
    response.writeHead(404).end();
  } else if (request.method === "GET") {
    controls(response);
  } else if (request.method !== "POST" || request.headers.origin !== origin) {
    response.writeHead(403).end();
  } else if (action === "webhook-private-on" || action === "webhook-private-off") {
    if (!webhookReceiver || !ready) {
      response.writeHead(409).end("The project webhook controls are unavailable.");
      return;
    }
    webhookAllowPrivate = action === "webhook-private-on";
    restartApp();
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["arm-restore-failure", "clear-restore-failure"].includes(action)) {
    if (!external || !ready || !mixedRepairSupported || process.env.CODEX_AUTH_JSON) {
      response.writeHead(409).end("Fixture repair restore failures are unavailable.");
      return;
    }
    if (action === "arm-restore-failure") writeFileSync(restoreFailureFile, "1");
    else rmSync(restoreFailureFile, { force: true });
    response.writeHead(303, { Location: controlPath }).end();
  } else if (action === "hold-proof-cleanup" || action === "release-proof-cleanup") {
    if (!proofCleanup || !ready) { response.writeHead(409).end("Proof cleanup control unavailable."); return; }
    if (action === "hold-proof-cleanup") proofCleanup.arm();
    else proofCleanup.release();
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["arm-write-failure", "clear-write-failure"].includes(action)) {
    if (!external || !ready) {
      response.writeHead(409).end("Fixture database failures are unavailable.");
      return;
    }
    if (writeFailure === "restoring writes") {
      response.writeHead(409).end("The fixture is restoring database writes.");
      return;
    }
    try {
      if (action === "arm-write-failure") {
        armWriteFailure(fixtureDb);
        writeFailure = "armed";
      } else {
        writeFailure = "restoring writes";
        await clearWriteFailure(fixtureDb);
        writeFailure = "off";
      }
    } catch (error) {
      if (writeFailure === "restoring writes") writeFailure = "armed";
      console.error("Could not set the fixture write failure", error);
      response.writeHead(500).end("Could not set the fixture database write failure.");
      return;
    }
    response.writeHead(303, { Location: controlPath }).end();
  } else if (action === "setup-validation-pass" || action === "setup-validation-fail") {
    if (!setupRepairSupported || !ready || !decideValidation(url.searchParams.get("id"), action === "setup-validation-pass" ? "pass" : "fail")) {
      response.writeHead(409).end("There is no matching paused base validation.");
      return;
    }
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["prepare-exit", "prepare-lost", "prepare-clear"].includes(action)) {
    if (!silentPrepareSupported) { response.writeHead(409).end("Recipe check failures are unavailable."); return; }
    if (action === "prepare-clear") rmSync(silentPrepareFile, { force: true });
    else writeFileSync(silentPrepareFile, action === "prepare-exit" ? "exit" : "lost");
    response.writeHead(303, { Location: controlPath }).end();
  } else if (action === "smtp-stall" || action === "smtp-normal") {
    if (!mailSupported) { response.writeHead(409).end("SMTP fixture is unavailable."); return; }
    mailStalled = action === "smtp-stall";
    response.writeHead(303, { Location: controlPath }).end();
  } else if (action === "set-allowlist" || action === "unset-allowlist") {
    let value;
    if (action === "set-allowlist") {
      value = new URLSearchParams(await text(request).catch(() => "")).get("allowed_users");
      if (value === null || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024) {
        response.writeHead(400).end("Invalid ALLOWED_USERS value.");
        return;
      }
    }
    if (!allowlistSupported || (!ready && !startupFailure)) {
      response.writeHead(409).end("The app allowlist controls are unavailable.");
      return;
    }
    allowedUsers = value;
    restartApp();
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["data-success", "data-fail", "data-empty"].includes(action)) {
    if (!dataRepairSupported || !ready) { response.writeHead(409).end("Data repair controls unavailable."); return; }
    writeFileSync(dataRepairMode, action.slice(5));
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["arm-second-try", "arm-mixed-retry", "continue-second-try"].includes(action)) {
    if (!secondTrySupported || !ready || (action === "arm-mixed-retry" && !mixedRetrySupported)) {
      response.writeHead(409).end("The second-try controls are unavailable.");
      return;
    }
    if (action !== "continue-second-try") {
      if (!readOptional(retryArmed) && !readOptional(retryHold)) {
        const token = randomUUID();
        writeFileSync(retryArmed, action === "arm-mixed-retry" ? mixedRetryPrefix + token : token);
      }
    } else if (!isMixedRetry(readOptional(retryHold))) {
      rmSync(retryArmed, { force: true });
      rmSync(retryHold, { force: true });
      rmSync(retryPaused, { force: true });
    }
    response.writeHead(303, { Location: controlPath }).end();
  } else if (captureProfile === "ssh" && (action === "ssh-shared-display" || action === "ssh-sandbox-display")) {
    if (action === "ssh-shared-display") writeFileSync(sharedDisplayOnlyFile, "1");
    else rmSync(sharedDisplayOnlyFile, { force: true });
    response.writeHead(303, { Location: controlPath }).end();
  } else if (["restart-orchestrator", "ssh-forks-on", "ssh-forks-off", "fork-endpoint-on", "fork-endpoint-off"].includes(action)) {
    const sshAction = action.startsWith("ssh-forks-");
    const endpointAction = action.startsWith("fork-endpoint-");
    if (!external || (!orchestratorReady && !orchestratorFailure) || (sshAction && !sshForksSupported) || (endpointAction && !forkEndpointSupported)) {
      response.writeHead(409).end("The orchestrator restart control is unavailable.");
      return;
    }
    if (sshAction) sshAllowForks = action === "ssh-forks-on";
    if (endpointAction) sharedEndpoint = action === "fork-endpoint-on" ? forkEndpointEnv(process.env) : null;
    if (orchestrator) {
      orchestratorReady = false;
      orchestratorRestarting = true;
      orchestrator.kill("SIGTERM");
    } else {
      startOrchestrator();
    }
    response.writeHead(303, { Location: controlPath }).end();
  } else if (!external && (!recovery || !ready)) {
    response.writeHead(409).end("The app restart controls are unavailable.");
  } else {
    switch (action) {
      case "hold":
      case "continue":
        hold = action === "hold";
        updateRelease();
        break;
      case "restart":
        if (!ready) {
          response.writeHead(409).end("The app restart control is unavailable.");
          return;
        }
        restartApp();
        break;
      default:
        response.writeHead(400).end("Unknown action.");
        return;
    }
    response.writeHead(303, { Location: controlPath }).end();
  }
}).listen(controlSocket, () => chmodSync(controlSocket, 0o666));
if (mailSupported) {
  const { startMailFixture } = await import("./mail-fixture.mjs");
  await startMailFixture(() => mailStalled);
}
if (process.env.ACCEPTANCE_OPENROUTER === "1") await startOpenRouterFixture();
if (quoteProxySupported) await startQuoteProvider();
if (process.env.ACCEPTANCE_REMOTE_KIND) {
  const cleanup = await startSandboxFixture();
  if (process.env.ACCEPTANCE_REMOTE_KIND === "fixture-http") {
    proofCleanup = cleanup;
    const mac = process.env.MACOS_SANDBOX_JSON;
    const { url, token } = mac ? JSON.parse(mac) : {
      url: "http://127.0.0.1:3081", token: "gespann-acceptance-fake-macos-token",
    };
    process.env.SANDBOX_PROVIDER_MACOS = "remote";
    process.env.MACOS_SANDBOX_REMOTE_URL = url;
    process.env.MACOS_SANDBOX_REMOTE_TOKEN = token;
    if (!mac) await startSandboxFixture(true);
  }
}
if (webhookSupported) webhookReceiver = await startWebhookReceiver();
startApp();
