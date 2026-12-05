import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "/app/dist/server/config.js";
import { createGithubFixture } from "./github-fixture.mjs";
import { forkEndpointAvailable, forkEndpointEnv } from "./fixture-fork-endpoint.mjs";

const env = {
  ACCEPTANCE_FORK_ENDPOINT: "1",
  ACCEPTANCE_REMOTE_KIND: "fixture-http",
  SANDBOX_PROVIDER: "remote",
  WORKER: "external",
};
assert.equal(forkEndpointAvailable(env), true);
assert.equal(forkEndpointAvailable({ ...env, ACCEPTANCE_REMOTE_KIND: "fixture-module" }), false);
assert.equal(forkEndpointAvailable({ ...env, CODEX_AUTH_JSON: "configured" }), false);
const worker = forkEndpointEnv(env);
assert.equal(worker.LITE, "1");
assert.match(worker.CODEX_API_KEY, /^GESPANN_FIXTURE_[-a-z0-9]+$/);
assert.equal(new URL(worker.CODEX_BASE_URL).origin, "http://127.0.0.1:3000");
const app = loadConfig({ ...env, SESSION_SECRET: "GESPANN_FIXTURE_APP_SESSION_SECRET" });
assert.equal(app.lite, false);
assert.equal(app.codexEndpoint, false);

const origin = "http://127.0.0.1:3000";
const dir = mkdtempSync(join(tmpdir(), "fixture-fork-endpoint-"));
try {
  const commits = { head: "b".repeat(40), base: "a".repeat(40), quoteHeads: {}, scenarioHeads: {} };
  const fixture = createGithubFixture(origin, commits, join(dir, "state.json"), {});
  /** @type {any} */
  let event;
  const result = await fixture.browser(new Request(`${origin}/fixture/github/acceptance-fixture/gespann-demo/pull/42`, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ fork: "trusted" }),
  }), {
    deliver: async (request) => {
      event = await request.json();
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(result.status, 303);
  assert.equal(event.pull_request.author_association, "MEMBER");
  assert.notEqual(event.pull_request.head.repo.id, event.pull_request.base.repo.id);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
