import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appJwt } from "/app/dist/server/github.js";
import { Db } from "/app/dist/server/db.js";
import { installationEvent } from "/app/dist/server/installations.js";
import { syncRepos } from "/app/dist/server/signin.js";
import { checkoutTokens } from "./github-checkout-tokens.mjs";
import { createGithubFixture, githubAppSettings, repoAccess, user } from "./github-fixture.mjs";

const origin = "http://127.0.0.1:3000";
const dir = mkdtempSync(join(tmpdir(), "fixture-lifecycle-"));
try {
  const createFixture = () => createGithubFixture(origin, {
    head: "b".repeat(40), base: "a".repeat(40), quoteHeads: {}, scenarioHeads: {},
  }, join(dir, "state.json"), {});
  const fixture = createFixture();
  const generateKey = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  const privateKey = generateKey();
  const settings = { ...githubAppSettings, privateKey };
  const github = fixture.github(settings);
  const jwt = () => appJwt(settings.appId, privateKey);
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
  const appApi = (path, authorization, method = "GET", body) => fixture.api(`https://api.github.com${path}`, {
    headers: authorization ? { Authorization: `Bearer ${authorization}` } : {}, method,
    body: body && JSON.stringify(body),
  });
  const tokenPath = (installation) => `/app/installations/${installation}/access_tokens`;
  const lookupPath = `/repos/${demo.full_name}/installation`;
  for (const credential of [
    undefined, token, "fixture-installation-token", "invalid.jwt.signature", appJwt(settings.appId, generateKey()),
    appJwt("0", privateKey),
    appJwt(settings.appId, privateKey, Math.floor(Date.now() / 1000) - 601),
  ]) {
    assert.equal((await appApi(lookupPath, credential)).status, 401);
    assert.equal((await appApi(tokenPath(501), credential, "POST")).status, 401);
  }
  assert.equal((await appApi(lookupPath, jwt())).status, 200);
  assert.equal((await appApi(tokenPath(501), jwt(), "POST")).status, 201);
  assert.equal((await appApi(tokenPath(501), jwt(), "POST", { repository_ids: [demo.repo_id], permissions: { contents: "read" } })).status, 201);
  await github.revokeCheckoutToken(await github.checkoutToken(501, demo.repo_id));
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
  const oldPull = `${origin}/fixture/github/${demo.full_name}/pull/42`;
  const transferredRepo = "fixture-transferred/gespann-demo";
  const newPull = `${origin}/fixture/github/${transferredRepo}/pull/42`;
  for (const current of [fixture, createFixture()]) {
    const client = current.github(settings);
    const pr = await client.asInstallation(502, "GET", `/repos/${transferredRepo}/pulls/42`);
    assert.equal(pr.html_url, newPull);
    assert.equal(pr.base.repo.full_name, transferredRepo);
    assert.equal(pr.head.repo.full_name, transferredRepo);
    const alias = await current.browser(new Request(oldPull), {});
    assert.equal(alias.status, 308);
    assert.equal(alias.headers.get("location"), newPull);
    const canonical = await current.browser(new Request(newPull), {});
    assert.equal(canonical.status, 200);
    assert.match(await canonical.text(), /Show the demo PR heading/);
  }
  const checkout = checkoutTokens(dir);
  const gitStatus = (token, repo) => checkout.gitStatus(
    `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, repo,
  );
  const otherRepo = repoAccess[1];
  const unaffected = await github.checkoutToken(501, otherRepo.repo_id);
  const beforeSuspend = await github.checkoutToken(502, demo.repo_id);
  assert.equal(gitStatus(beforeSuspend, transferredRepo), 200);
  assert.equal(gitStatus(unaffected, otherRepo.full_name), 200);
  await change("suspend", "installation");
  assert.equal(gitStatus(beforeSuspend, transferredRepo), 401, "checkout grant survives suspension");
  assert.equal(gitStatus(unaffected, otherRepo.full_name), 200);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST")).status, 403);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST", { repository_ids: [demo.repo_id] })).status, 403);
  assert.equal(db.project(project).installation_id, 0);
  await change("unsuspend", "installation");
  assert.equal(db.project(project).installation_id, 502);
  assert.equal(gitStatus(beforeSuspend, transferredRepo), 401);
  const beforeDelete = await github.checkoutToken(502, demo.repo_id);
  assert.equal(gitStatus(beforeDelete, transferredRepo), 200);
  await change("delete", "installation");
  assert.equal(gitStatus(beforeDelete, transferredRepo), 401, "checkout grant survives deletion");
  assert.equal(gitStatus(unaffected, otherRepo.full_name), 200);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST")).status, 404);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST", { repository_ids: [demo.repo_id] })).status, 404);
  assert.equal(db.project(project).installation_id, 0);
  await change("reinstall", "installation");
  assert.equal(db.project(project).installation_id, 503);
  assert.equal((await appApi(tokenPath(503), jwt(), "POST")).status, 201);
  assert.equal(gitStatus(beforeDelete, transferredRepo), 401);
  assert.equal(gitStatus(await github.checkoutToken(503, demo.repo_id), transferredRepo), 200);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
