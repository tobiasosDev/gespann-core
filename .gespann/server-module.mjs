import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { onboardingUser } from "./github-fixture.mjs";
import { readOptional } from "./restart-state.mjs";

const path = "/fixture/server-module";
const label = "Server module";
const refusal = "PR #42 was denied by the acceptance server module.";
const testerCap = { jobs: 1, reason: "The acceptance fixture plan" };
const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export default function acceptanceServerModule(env) {
  const origin = new URL(env.ACCEPTANCE_URL).origin;
  const queueSupported = env.ACCEPTANCE_MODULE_QUEUE === "1";
  const capSupported = env.ACCEPTANCE_JOB_CAP === "1";
  const richSettings = env.ACCEPTANCE_RICH_SETTINGS === "1";
  const firstRunSupported = env.ACCEPTANCE_MODULE_FIRST_RUN === "1";
  const fieldSupported = env.ACCEPTANCE_SETTINGS_FIELD === "1";
  const runEndedSupported = !!env.ACCEPTANCE_WEBHOOK_URL;
  const stateFile = join(env.DATA_DIR, "fixture-server-module.json");
  const pending = new Map();
  const codes = new Map();
  let state = JSON.parse(readOptional(stateFile) ?? '{"deny":false,"jobs":[]}');

  function save(next) {
    const temp = stateFile + ".tmp";
    writeFileSync(temp, JSON.stringify(next));
    renameSync(temp, stateFile);
    state = next;
  }

  return {
    name: "acceptance-server-module",
    links: [{ label, href: path }],
    // Listed on each project's Setup page under Building blocks (docs/kits.md, "Blocks from the host").
    blocks: [
      {
        name: "fixture-parcels",
        about: "Parcel carrier (fixture)",
        provides: { PARCELS_URL: "$URL/v1" },
        note: "Every parcel ships at once at $PARCELS_URL.",
        options: { webhook: { about: "where status changes go", kind: "url" } },
        program: "export default () => (req) => new URL(req.url).pathname === '/v1/parcels' ? Response.json({ id: 'par_1' }) : undefined;",
      },
      {
        name: "fixture-rates",
        about: "Exchange rates (fixture)",
        provides: { RATES_URL: "$URL/v1" },
        note: "Covers nothing: every call to $RATES_URL is a gap.",
        program: "export default () => () => undefined;",
      },
    ],
    firstRun: firstRunSupported ? (user) => {
      if (user.login !== onboardingUser.login) return [];
      if (state.firstRunThrows) throw new Error("Acceptance fixture firstRun failure");
      return [
        { id: "fixture-plan", title: "Review the fixture plan", text: "Open the local fixture plan before or during setup.", done: false, action: { label: "Open fixture plan", href: "/settings#fixture-plan" } },
        { id: "Bad Step Id", title: "Malformed fixture step", text: "The ID contains spaces.", done: false },
        { id: "fixture-unsafe-action", title: "Fixture step with an unsafe action", text: "This step has a disallowed action URL.", done: false, action: { label: "Unsafe fixture action", href: "data:text/plain,fixture" } },
      ];
    } : undefined,
    signIn: [{
      id: "fixture-id",
      label: "Continue with Fixture ID",
      authorizeUrl({ redirectUri, state }) {
        pending.set(state, { redirectUri, expires: Date.now() + 600_000 });
        return `${origin}/fixture/identity?state=${encodeURIComponent(state)}`;
      },
      async identify({ query, redirectUri }) {
        const grant = codes.get(query.code);
        codes.delete(query.code);
        if (!grant || grant.expires < Date.now() || grant.redirectUri !== redirectUri) throw new Error("Invalid fixture authorization code");
        return { subject: grant.subject, email: `${grant.subject}@example.test` };
      },
    }],
    settings: (user) => {
      const account = state.accounts?.[user.id] ?? {};
      const plan = account.plan ?? "Starter";
      const limit = account.limit ?? 20;
      const used = account.used ?? 6;
      /** @type {import("/app/dist/server/extension.js").SettingsRow[]} */
      const rows = [
        { kind: "text", text: `Fixture account: ${user.login}` },
        { kind: "meter", label: `Legacy usage: ${used} of ${limit}`, value: used, max: limit },
        { kind: "button", label: "Reset fixture usage", action: "/api/fixture-plan/reset" },
        { kind: "number", label: "Fixture limit", name: "limit", value: limit, min: 1, max: 100, step: 1, prefix: "#", button: "Save limit", action: "/api/fixture-plan/limit" },
      ];
      if (fieldSupported) rows.push({
        kind: "field", label: "Fixture note", name: "note", placeholder: "Enter a fixture note",
        type: "text", button: "Save note", action: "/api/fixture-plan/note",
      });
      if (richSettings) rows.push(
        { kind: "summary", title: `${plan} plan`, text: "Local fixture subscription", button: { label: "Refresh usage", action: "/api/fixture-plan/refresh", primary: true }, meter: { value: used, max: limit, label: `${used} runs used`, aside: `${limit} runs available` } },
        { kind: "heading", text: "Choose a fixture plan" },
        { kind: "table", columns: [{ label: "Plan" }, { label: "Runs", align: "right" }, { label: "Price", align: "right" }], rows: [
          { cells: ["Starter", "20", "$0"], current: plan === "Starter", tag: plan === "Starter" ? "Current" : undefined, button: { label: "Choose Starter", action: "/api/fixture-plan/starter" } },
          { cells: ["Team", "100", "$12"], current: plan === "Team", tag: plan === "Team" ? "Current" : undefined, button: { label: "Choose Team", action: "/api/fixture-plan/team", primary: true } },
          { cells: ["Documentation", "—", "—"], button: { label: "Open guide", href: "https://example.com/" } },
          { cells: ["Support", "—", "—"], button: { label: "Email support", href: "mailto:fixture@example.test" } },
          { cells: ["Unsafe script", "—", "—"], button: { label: "Unsafe script link", href: "javascript:alert(1)" } },
          { cells: ["Unsafe data", "—", "—"], button: { label: "Unsafe data link", href: "data:text/html,fixture" } },
        ] },
        { kind: "note", text: "Fixture plans and usage are local and do not bill anyone." },
      );
      return [{ id: "fixture-plan", title: "Fixture plan", description: "Account details from the acceptance server module.", badge: { text: "Active", tone: "ok" }, rows }];
    },
    // The GitHub fixture serves only demo PR #42. Setup and other job kinds remain allowed.
    admit: (job) => {
      save({ ...state, admissions: [...(state.admissions ?? []), job] });
      if (job.kind === "run" && state.deny) return refusal;
      if (queueSupported && job.kind === "run" && state.holds?.[job.owner.login]) return { waitMs: 5000, reason: "Waiting for the acceptance fixture to admit this owner." };
      return null;
    },
    priority: queueSupported ? (owner) => state.priorities?.[owner.login] ?? 0 : undefined,
    jobCap: capSupported ? (owner) => owner.login === "acceptance-tester" && state.capEnabled !== false ? testerCap : null : undefined,
    jobEnded: (end) => save({ ...state, jobs: [...state.jobs, end] }),
    runEnded: runEndedSupported ? (end) => save({ ...state, runs: [...(state.runs ?? []), end] }) : undefined,
    routes(app, { user }) {
      app.post("/api/fixture-plan/:action", async (c) => {
        const viewer = user(c);
        if (!viewer) return c.json({ error: "Sign in required" }, 401);
        const action = c.req.param("action");
        const body = action === "limit" || (fieldSupported && action === "note") ? await c.req.json().catch(() => null) : null;
        const account = { ...(state.accounts?.[viewer.id] ?? {}) };
        if (action === "limit") {
          if (!Number.isInteger(body?.limit) || body.limit < 1 || body.limit > 100) return c.json({ error: "Limit must be an integer from 1 to 100." });
          account.limit = body.limit;
        } else if (fieldSupported && action === "note") {
          if (typeof body?.note !== "string") return c.json({ error: "Enter a fixture note." });
          account.note = body.note;
        } else if (action === "reset") account.used = 0;
        else if (action === "refresh") account.used = 6;
        else if (action === "starter" || action === "team") account.plan = action === "team" ? "Team" : "Starter";
        else return c.json({ error: "Unknown fixture action" }, 404);
        save({ ...state, accounts: { ...state.accounts, [viewer.id]: account } });
        return c.json({ ok: true });
      });
      app.get("/fixture/identity", (c) => {
        const state = c.req.query("state") || "";
        const request = pending.get(state);
        if (!request || request.expires < Date.now()) return c.text("Sign-in request expired", 400);
        c.header("Cache-Control", "no-store");
        return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture ID</title></head>
          <body><main><h1>Fixture ID</h1><p>Sign in with the local acceptance identity.</p>
          <form method="post" action="/fixture/identity"><input type="hidden" name="state" value="${escape(state)}">
          <button name="account" value="fixture-tester">Continue as fixture-tester</button></form></main></body></html>`);
      });
      app.post("/fixture/identity", async (c) => {
        if (c.req.header("origin") !== origin) return c.text("Forbidden", 403);
        const form = await c.req.formData();
        const state = String(form.get("state") || "");
        const request = pending.get(state);
        pending.delete(state);
        if (!request || request.expires < Date.now() || form.get("account") !== "fixture-tester") return c.text("Invalid sign-in request", 400);
        const code = randomBytes(24).toString("hex");
        codes.set(code, { ...request, subject: "fixture-tester" });
        const target = new URL(request.redirectUri);
        target.searchParams.set("state", state);
        target.searchParams.set("code", code);
        return c.redirect(target.toString(), 303);
      });
      app.get(path, (c) => {
        const viewer = user(c);
        if (!viewer) return c.redirect("/");
        const capEnabled = state.capEnabled !== false;
        const note = state.accounts?.[viewer.id]?.note;
        const runs = (state.runs ?? []).slice().reverse().map((end) => `<li><pre>${escape(JSON.stringify(end, null, 2))}</pre></li>`).join("");
        const admissions = (state.admissions ?? []).slice().reverse().map((job) => `<li><pre>${escape(JSON.stringify(job, null, 2))}</pre></li>`).join("");
        const rows = state.jobs.slice().reverse().map(({ jobId, kind, projectId, owner, repo, private: isPrivate, status, seconds, started, finished }) => `
          <tr><td>${escape(jobId)}</td><td>${escape(kind)}</td><td>${escape(projectId)}</td>
          <td>${escape(owner.login)} (#${escape(owner.id)})</td><td>${escape(repo ?? "not provided")}</td><td>${escape(isPrivate ?? "not provided")}</td><td>${escape(status)}</td>
          <td>${escape(seconds)}</td><td>${escape(started)}</td><td>${escape(finished)}</td></tr>`).join("");
        c.header("Cache-Control", "no-store");
        return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1"><title>${label}</title>
          <style>body{font:16px system-ui;max-width:76rem;margin:3rem auto;padding:0 1rem}
          form{display:flex;gap:.5rem}button{font:inherit;padding:.35rem .7rem}
          .records{overflow-x:auto}table{border-collapse:collapse}th,td{padding:.5rem;text-align:left;border-bottom:1px solid #bbb}</style>
          </head><body><main><p><a href="/projects">Back to Projects</a></p>
          <h1>${label}</h1><p>Signed in as ${escape(viewer.login)}</p>
          ${firstRunSupported && viewer.login === onboardingUser.login ? `<h2>Onboarding steps</h2>
          <p>firstRun is ${state.firstRunThrows ? "throwing" : "returning fixture steps"}.</p>
          <form method="post" action="${path}">
            <button name="firstRun" value="${state.firstRunThrows ? "restore" : "throw"}">${state.firstRunThrows ? "Restore onboarding steps" : "Make firstRun throw"}</button>
          </form>` : ""}
          <h2>PR #42 admission</h2><p>PR #42 is currently ${state.deny ? "denied" : "allowed"}.</p>
          <p>Refusal reason: ${refusal}</p>
          <form method="post" action="${path}">
            <button name="admission" value="allow"${state.deny ? "" : " disabled"}>Allow PR #42</button>
            <button name="admission" value="deny"${state.deny ? " disabled" : ""}>Deny PR #42</button>
          </form>
          ${capSupported ? `<h2>Owner job cap</h2>
          <p>The one-job cap for acceptance-tester is ${capEnabled ? "enabled" : "disabled"}.</p>
          <form method="post" action="${path}">
            <button name="cap" value="${capEnabled ? "disable" : "enable"}">${capEnabled ? "Disable" : "Enable"} owner cap</button>
          </form>` : ""}
          ${queueSupported ? `<h2>Queue controls</h2><p>Held runs return a five-second wait: Waiting for the acceptance fixture to admit this owner. Changes persist across app restarts. Refresh this page for records.</p>
          ${["acceptance-tester", "acceptance-guest"].map((login) => `<h3>${login}</h3><p>Runs are ${state.holds?.[login] ? "held" : "allowed"}; priority ${escape(state.priorities?.[login] ?? 0)}.</p>
          <form method="post" action="${path}"><input type="hidden" name="owner" value="${login}">
          <button name="hold" value="${state.holds?.[login] ? "release" : "hold"}">${state.holds?.[login] ? "Release" : "Hold"} ${login} runs</button>
          <label>Priority <input type="text" inputmode="numeric" name="priority" value="${escape(state.priorities?.[login] ?? 0)}"></label><button name="setPriority" value="yes">Set ${login} priority</button></form>`).join("")}` : ""}
          <h2>admit payloads</h2>${admissions ? `<ol>${admissions}</ol>` : "<p>No admissions yet.</p>"}
          <h2>jobEnded records</h2><p><a href="${path}">Refresh records</a></p>
          ${rows ? `<div class="records"><table aria-label="jobEnded records"><thead><tr><th>Job ID</th><th>Kind</th><th>Project ID</th>
          <th>Owner</th><th>Repository</th><th>Private</th><th>Status</th><th>Elapsed seconds</th><th>Started</th><th>Finished</th></tr></thead>
          <tbody>${rows}</tbody></table></div>` : "<p>No jobs have ended yet.</p>"}
          ${runEndedSupported ? `<h2>runEnded records</h2>${runs ? `<ol>${runs}</ol>` : "<p>No runs have ended yet.</p>"}` : ""}
          ${fieldSupported ? `<h2>Fixture note submission</h2>${note === undefined ? "<p>No note submitted yet.</p>" : `<pre>${escape(note)}</pre>`}` : ""}
          </main></body></html>`);
      });
      app.post(path, async (c) => {
        const viewer = user(c);
        if (!viewer || c.req.header("origin") !== origin) return c.text("Forbidden", 403);
        const form = await c.req.formData();
        const firstRun = form.get("firstRun");
        if (firstRunSupported && viewer.login === onboardingUser.login && (firstRun === "throw" || firstRun === "restore")) {
          save({ ...state, firstRunThrows: firstRun === "throw" });
          return c.redirect(path, 303);
        }
        const cap = form.get("cap");
        if (capSupported && (cap === "enable" || cap === "disable")) {
          save({ ...state, capEnabled: cap === "enable" });
          return c.redirect(path, 303);
        }
        const owner = form.get("owner");
        if (queueSupported && ["acceptance-tester", "acceptance-guest"].includes(owner)) {
          const hold = form.get("hold");
          if (hold === "hold" || hold === "release") save({ ...state, holds: { ...state.holds, [owner]: hold === "hold" } });
          else if (form.get("setPriority") === "yes") {
            const raw = String(form.get("priority") ?? "");
            const priority = Number(raw);
            if (!/^-?\d+$/.test(raw) || !Number.isInteger(priority) || priority < -100 || priority > 100) return c.text("Priority must be an integer from -100 to 100", 400);
            save({ ...state, priorities: { ...state.priorities, [owner]: priority } });
          } else return c.text("Unknown queue action", 400);
          return c.redirect(path, 303);
        }
        const admission = form.get("admission");
        if (admission !== "allow" && admission !== "deny") return c.text("Unknown admission choice", 400);
        save({ ...state, deny: admission === "deny" });
        return c.redirect(path, 303);
      });
    },
  };
}
