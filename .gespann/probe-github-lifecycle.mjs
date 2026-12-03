import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "/app/dist/server/db.js";
import { installationEvent } from "/app/dist/server/installations.js";
import { syncRepos } from "/app/dist/server/signin.js";
import { createGithubFixture, githubAppSettings, repoAccess, user } from "./github-fixture.mjs";

const origin = "http://127.0.0.1:3000";
const dir = mkdtempSync(join(tmpdir(), "fixture-lifecycle-"));
try {
  const fixture = createGithubFixture(origin, { quoteHeads: {}, scenarioHeads: {} }, join(dir, "state.json"), {});
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const github = fixture.github({ ...githubAppSettings, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) });
  const db = new Db(":memory:");
  const account = db.upsertUser({ github_id: user.id, login: user.login, name: user.name, avatar: null });
  const demo = repoAccess[0];
  const project = db.createProject({ owner_id: account.id, installation_id: 501, repo: demo.full_name, repo_id: demo.repo_id, default_branch: "main" });
  const token = "fixture-user-token-1001";
  const change = async (action, expectedEvent) => {
    const result = await fixture.browser(new Request(`${origin}/fixture/github/lifecycle`, {
      method: "POST", headers: { origin }, body: new URLSearchParams({ action, account: user.login }),
    }), {
      deliver: async (request) => {
        const body = await request.text();
        const signature = createHmac("sha256", githubAppSettings.webhookSecret).update(body).digest("hex");
        assert.equal(request.headers.get("x-hub-signature-256"), `sha256=${signature}`);
        assert.equal(request.headers.get("x-github-event"), expectedEvent);
        await installationEvent(db, () => github, expectedEvent, JSON.parse(body));
        return new Response(null, { status: 202 });
      },
    });
    assert.equal(result.status, 303);
  };
  await syncRepos(db, github, token, account.id);
  assert.ok(db.repos(account.id).some((repo) => repo.repo_id === demo.repo_id));
  await change("remove-member", "member");
  await syncRepos(db, github, token, account.id);
  assert.ok(!db.repos(account.id).some((repo) => repo.repo_id === demo.repo_id));
  await change("restore-member", "member");
  await change("revoke", "github_app_authorization");
  await assert.rejects(github.user(token), { status: 401 });

  await change("remove-repository", "installation_repositories");
  assert.equal(db.project(project).installation_id, 0);
  await change("restore-repository", "installation_repositories");
  assert.equal(db.project(project).installation_id, 501);
  await change("transfer", "repository");
  assert.equal(db.project(project).repo, "fixture-transferred/gespann-demo");
  assert.equal(db.project(project).default_branch, "release");
  assert.equal(db.project(project).installation_id, 502);
  await change("suspend", "installation");
  assert.equal(db.project(project).installation_id, 0);
  await change("unsuspend", "installation");
  assert.equal(db.project(project).installation_id, 502);
  await change("delete", "installation");
  assert.equal(db.project(project).installation_id, 0);
  await change("reinstall", "installation");
  assert.equal(db.project(project).installation_id, 503);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
