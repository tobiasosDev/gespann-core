import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubRateLimited } from "/app/dist/server/github.js";
import { Db } from "/app/dist/server/db.js";
import { createGithubFixture, githubAppSettings } from "./github-fixture.mjs";

process.env.ACCEPTANCE_UPSTREAM_CI = "1";
const origin = "http://127.0.0.1:3000";
const repo = "acceptance-fixture/gespann-demo";
const head = "b".repeat(40);
const commits = { head, base: "a".repeat(40), quoteHeads: {}, scenarioHeads: {} };
const dir = mkdtempSync(join(tmpdir(), "fixture-ci-"));
try {
  const fixture = createGithubFixture(origin, commits, join(dir, "state.json"), {});
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const github = fixture.github({ ...githubAppSettings, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) });
  const db = new Db(":memory:");
  const change = async (action) => {
    const result = await fixture.browser(new Request(`${origin}/fixture/github/${repo}/pull/42`, {
      method: "POST", headers: { origin }, body: new URLSearchParams({ "upstream-ci": action, head }),
    }), { deliver: async () => new Response(null, { status: 202 }) });
    assert.equal(result.status, 303);
  };
  const checks = () => github.otherChecks(501, repo, head, db, "main", 0);
  await change("failure");
  assert.ok((await checks()).failed.length);
  await change("success");
  const recovered = await checks();
  assert.equal(recovered.failed.length, 0);
  assert.ok(recovered.passed.length);
  assert.match((await github.earlierCiFailures(501, repo, head, db)).join("\n"), /fixture\/ci.*earlier failures 1/);
  for (const endpoint of ["check-runs?filter=all&", "statuses?"]) {
    const url = `https://api.github.com/repos/${repo}/commits/${head}/${endpoint}per_page=1`;
    const options = { headers: { Authorization: "Bearer fixture-installation-token" } };
    const first = await fixture.api(url, options);
    const next = first.headers.get("link").match(/<(.+)>; rel="next"/)[1];
    const response = await fixture.api(next, options);
    const rows = await response.json();
    assert.equal((rows.check_runs ?? rows)[0].conclusion ?? rows[0].state, "failure");
    assert.equal(response.headers.get("link"), null);
  }
  await change("limit");
  await assert.rejects(checks(), GithubRateLimited);
  assert.ok(db.ciRetryAt(501) > Date.now());
} finally {
  rmSync(dir, { recursive: true, force: true });
}
