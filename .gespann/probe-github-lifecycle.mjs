import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appJwt } from "/app/dist/server/github.js";
import { Db } from "/app/dist/server/db.js";
import { installationEvent } from "/app/dist/server/installations.js";
import { syncRepos } from "/app/dist/server/signin.js";
import { checkoutTokens } from "./github-checkout-tokens.mjs";
import { createGithubFixture, githubAppSettings, guest, legacyWriter, repoAccess, user, writer } from "./github-fixture.mjs";

process.env.ACCEPTANCE_ISSUE_GOALS = "1";
const origin = "http://127.0.0.1:3000";
const dir = mkdtempSync(join(tmpdir(), "fixture-lifecycle-"));
try {
  writeFileSync(join(dir, "state.json"), JSON.stringify({ issueLinked: true }));
  const createFixture = (stateFile = join(dir, "state.json")) => createGithubFixture(origin, {
    head: "b".repeat(40), base: "a".repeat(40), quoteHeads: {}, scenarioHeads: {},
  }, stateFile, {});
  const fixture = createFixture();
  const generateKey = () => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const privateKey = generateKey();
  const settings = { ...githubAppSettings, privateKey };
  const github = fixture.github(settings);
  const jwt = () => appJwt(settings.appId, privateKey);
  const db = new Db(":memory:");
  const account = db.upsertUser({ github_id: user.id, login: user.login, name: user.name, avatar: null });
  const demo = repoAccess[0];
  const project = db.createProject({ owner_id: account.id, installation_id: 501, repo: demo.full_name, repo_id: demo.repo_id, default_branch: "main" });
  const token = "fixture-user-token-1001";
  const change = async (action, expectedEvent, member = user) => {
    const result = await fixture.browser(new Request(`${origin}/fixture/github/lifecycle`, {
      method: "POST", headers: { origin }, body: new URLSearchParams({ action, account: member.login }),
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
  const checkout = checkoutTokens(dir);
  const gitStatus = (token, repo) => checkout.gitStatus(
    token && `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`, repo,
  );
  const visibility = async (value, repo = demo.full_name, current = fixture) => {
    const result = await current.browser(new Request(`${origin}/fixture/github/visibility`, {
      method: "POST", headers: { origin }, body: new URLSearchParams({ action: "change", repo, visibility: value }),
    }), {});
    assert.equal(result.status, 303);
  };
  // Metadata by name and ID, REST content, Git, GraphQL linked issues, and GraphQL draft.
  // User access tokens only reach the product's sign-in paths, so omit personal Git and draft cases.
  /** @param {string} label @param {string} repo @param {string | undefined} credential @param {string | undefined} gitToken @param {[number, number, number | undefined, number, number?]} statuses */
  const access = async (label, repo, credential, gitToken, [metadata, content, git, linked, draft]) => {
    const [owner, name] = repo.split("/");
    const paths = [
      [`/repositories/${demo.repo_id}`, metadata],
      [`/repos/${repo}`, metadata],
      [`/repos/${repo}/pulls/42/files`, content],
    ];
    for (const [path, status] of paths) {
      assert.equal((await appApi(path, credential)).status, status, `${label}: GET ${path}`);
    }
    if (git !== undefined) assert.equal(gitStatus(gitToken, repo), git, `${label}: Git checkout`);
    const query = {
      query: "query($owner: String!, $name: String!, $pr: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $pr) { closingIssuesReferences(first: 10) { nodes { number } } } } }",
      variables: { owner, name, pr: 42 },
    };
    assert.equal((await appApi("/graphql", credential, "POST", query)).status, linked, `${label}: linked issues`);
    if (draft !== undefined) {
      const mutation = {
        query: "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
        variables: { id: `fixture-pr-42-${demo.repo_id}` },
      };
      assert.equal((await appApi("/graphql", credential, "POST", mutation)).status, draft, `${label}: draft write`);
    }
  };
  const otherRepo = repoAccess[1];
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
  // Every start of a run looks up the push. When that read fails, the run says "Timing incomplete".
  assert.deepEqual(await github.asInstallation(501, "GET", `/repos/${demo.full_name}/activity`), []);
  await syncRepos(db, github, token, account.id);
  assert.ok(db.repos(account.id).some((repo) => repo.repo_id === demo.repo_id));
  await access("anonymous / private", demo.full_name, undefined, undefined, [404, 404, 401, 403, 403]);
  await access("collaborator / private", demo.full_name, token, undefined, [200, 200, undefined, 200]);
  await visibility("public");
  await access("anonymous / public", demo.full_name, undefined, undefined, [200, 200, 200, 403, 403]);
  await access("collaborator / public", demo.full_name, token, undefined, [200, 200, undefined, 200]);
  await change("remove-member", "member");
  await access("removed collaborator / public", demo.full_name, token, undefined, [200, 200, undefined, 200]);
  await visibility("private");
  await access("removed collaborator / private", demo.full_name, token, undefined, [404, 404, undefined, 404]);
  await syncRepos(db, github, token, account.id);
  assert.ok(!db.repos(account.id).some((repo) => repo.repo_id === demo.repo_id));
  await change("restore-member", "member");
  const writerToken = `fixture-user-token-${writer.id}`;
  assert.deepEqual((await github.userRepos(writerToken, 501)).find((repo) => repo.id === demo.repo_id)?.permissions, { admin: false, push: true });
  assert.equal((await github.collaboratorPermission(501, demo.full_name, legacyWriter.login)).permission, "write");
  await change("remove-member", "member", writer);
  assert.ok(!(await github.userRepos(writerToken, 501)).some((repo) => repo.id === demo.repo_id));
  await assert.rejects(github.collaboratorPermission(501, demo.full_name, writer.login), { status: 404 });
  assert.equal((await github.collaboratorPermission(501, otherRepo.full_name, writer.login)).permission, "write");
  await change("restore-member", "member", writer);
  await change("revoke", "github_app_authorization");
  await assert.rejects(github.user(token), { status: 401 });

  const grant = await appApi(tokenPath(501), jwt(), "POST", { repository_ids: [demo.repo_id, otherRepo.repo_id] });
  assert.equal(grant.status, 201);
  const { token: beforeRemoval } = await grant.json();
  assert.equal(gitStatus(beforeRemoval, demo.full_name), 200);
  await change("remove-repository", "installation_repositories");
  assert.equal(gitStatus(beforeRemoval, demo.full_name), 404, "checkout grant survives repository removal");
  assert.equal(gitStatus(beforeRemoval, otherRepo.full_name), 200);
  assert.equal(db.project(project).installation_id, 0);
  const previousInstallation = await github.installationToken(501);
  await access("removed from installation / private", demo.full_name, previousInstallation, beforeRemoval, [404, 404, 404, 404, 404]);
  await visibility("public");
  await access("removed from installation / public", demo.full_name, previousInstallation, beforeRemoval, [200, 200, 200, 200, 403]);
  await visibility("private");
  await change("restore-repository", "installation_repositories");
  assert.equal(db.project(project).installation_id, 501);
  assert.equal(gitStatus(beforeRemoval, demo.full_name), 404, "restoring the repository revived an old grant");
  const beforeTransfer = await github.checkoutToken(501, demo.repo_id);
  assert.equal(gitStatus(beforeTransfer, demo.full_name), 200);
  await visibility("public");
  assert.equal(checkout.isPublic(demo.full_name), true);
  await change("transfer", "repository");
  assert.equal(db.project(project).repo, "fixture-transferred/gespann-demo");
  assert.equal(db.project(project).default_branch, "release");
  assert.equal(db.project(project).installation_id, 502);
  const oldPull = `${origin}/fixture/github/${demo.full_name}/pull/42`;
  const transferredRepo = "fixture-transferred/gespann-demo";
  assert.equal(gitStatus(beforeTransfer, demo.full_name), 404, "checkout grant survives transfer under the old name");
  assert.equal(gitStatus(beforeRemoval, otherRepo.full_name), 200);
  const currentInstallation = await github.installationToken(502);
  const currentGrant = await github.checkoutToken(502, demo.repo_id);
  assert.equal(checkout.isPublic(demo.full_name), false);
  assert.equal(checkout.isPublic(transferredRepo), true);
  assert.equal(await github.repoPrivate(501, demo.repo_id), false, "the previous installation can still see public metadata");
  const publicMetadata = await github.asInstallation(501, "GET", `/repos/${transferredRepo}`);
  assert.equal(publicMetadata.private, false);
  assert.equal(publicMetadata.full_name, transferredRepo);
  await access("installed / public", transferredRepo, currentInstallation, currentGrant, [200, 200, 200, 200, 200]);
  await access("transferred away / public", transferredRepo, previousInstallation, beforeTransfer, [200, 200, 200, 200, 403]);
  assert.equal((await github.linkedIssues(501, transferredRepo, 42, null))[0]?.ref, "#17");
  const publicPull = await github.pull(501, transferredRepo, 42);
  await assert.rejects(github.setDraft(501, publicPull.node_id, true), { status: 403 });
  assert.equal((await github.pull(502, transferredRepo, 42)).draft, false);
  assert.ok(!(await github.installationRepos(501)).some((repo) => repo.id === demo.repo_id));
  await assert.rejects(github.checkoutToken(501, demo.repo_id), { status: 404 });
  await visibility("private", transferredRepo);
  assert.equal(checkout.isPublic(transferredRepo), false);
  await access("installed / private", transferredRepo, currentInstallation, currentGrant, [200, 200, 200, 200, 200]);
  await access("transferred away / private", transferredRepo, previousInstallation, beforeTransfer, [404, 404, 404, 404, 404]);
  await assert.rejects(github.repoPrivate(501, demo.repo_id), { status: 404 });
  await assert.rejects(github.asInstallation(501, "GET", `/repos/${transferredRepo}`), { status: 404 });
  // Comparison mode cannot replace seeded metadata or open private access.
  const fetchImpl = globalThis.fetch;
  const compareToken = process.env.GITHUB_COMPARE_TOKEN;
  try {
    process.env.GITHUB_COMPARE_TOKEN = "GESPANN_FIXTURE_compare";
    globalThis.fetch = async () => Response.json({ id: demo.repo_id });
    const metadata = `/repositories/${demo.repo_id}`;
    assert.equal((await appApi(metadata, await github.installationToken(501))).status, 404, "comparison token bypasses seeded repository scope");
    const ownRepository = await appApi(metadata, await github.installationToken(502));
    assert.equal(ownRepository.status, 200);
    assert.equal((await ownRepository.json()).full_name, transferredRepo);
  } finally {
    globalThis.fetch = fetchImpl;
    if (compareToken === undefined) delete process.env.GITHUB_COMPARE_TOKEN;
    else process.env.GITHUB_COMPARE_TOKEN = compareToken;
  }
  const newPull = `${origin}/fixture/github/${transferredRepo}/pull/42`;
  await assert.rejects(github.collaboratorPermission(501, transferredRepo, writer.login), { status: 404 });
  assert.equal((await github.collaboratorPermission(502, transferredRepo, writer.login)).permission, "write");
  const comment = await fixture.browser(new Request(newPull, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ comment: "Fixture comment", association: "CONTRIBUTOR" }),
  }), {
    deliver: async (request) => {
      const event = await request.json();
      assert.equal(request.headers.get("x-github-event"), "issue_comment");
      assert.equal(event.sender.id, guest.id);
      assert.equal(event.installation.id, 502);
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(comment.status, 303);
  for (const current of [fixture, createFixture()]) {
    const client = current.github(settings);
    const pr = await client.asInstallation(502, "GET", `/repos/${transferredRepo}/pulls/42`);
    assert.equal(pr.html_url, newPull);
    assert.equal(pr.base.repo.full_name, transferredRepo);
    assert.equal(pr.head.repo.full_name, transferredRepo);
    await assert.rejects(client.setDraft(501, pr.node_id, true), { status: 404 });
    assert.equal((await client.asInstallation(502, "GET", `/repos/${transferredRepo}/pulls/42`)).draft, false);
    await assert.rejects(client.linkedIssues(501, transferredRepo, 42, null), { status: 404 });
    await assert.rejects(client.linkedIssues(501, demo.full_name, 46, null), { status: 404 });
    await client.setDraft(502, pr.node_id, true);
    assert.equal((await client.asInstallation(502, "GET", `/repos/${transferredRepo}/pulls/42`)).draft, true);
    await client.setDraft(502, pr.node_id, false);
    const [linkedIssue] = await client.linkedIssues(502, transferredRepo, 42, null);
    assert.equal(linkedIssue?.ref, "#17");
    assert.equal(linkedIssue?.url, `${origin}/fixture/github/${transferredRepo}/issues/17`);
    assert.equal((await current.browser(new Request(linkedIssue.url), {})).status, 200);
    assert.deepEqual(await client.linkedIssues(502, transferredRepo, 46, null), []);
    const alias = await current.browser(new Request(oldPull), {});
    assert.equal(alias.status, 308);
    assert.equal(alias.headers.get("location"), newPull);
    const canonical = await current.browser(new Request(newPull), {});
    assert.equal(canonical.status, 200);
    assert.match(await canonical.text(), /Show the demo PR heading/);
  }
  const unaffected = await github.checkoutToken(501, otherRepo.repo_id);
  const beforeSuspend = await github.checkoutToken(502, demo.repo_id);
  assert.equal(gitStatus(beforeSuspend, transferredRepo), 200);
  assert.equal(gitStatus(unaffected, otherRepo.full_name), 200);
  const installationCredential = await github.installationToken(502);
  const listing = "/installation/repositories";
  const beforeSuspension = await appApi(listing, installationCredential);
  assert.equal(beforeSuspension.status, 200);
  await change("suspend", "installation");
  assert.equal((await appApi(listing, installationCredential)).status, 403, "suspended installation token accesses REST");
  await assert.rejects(github.linkedIssues(502, transferredRepo, 42, null), { status: 403 });
  assert.equal(gitStatus(beforeSuspend, transferredRepo), 401, "checkout grant survives suspension");
  await access("suspended / private", transferredRepo, installationCredential, beforeSuspend, [403, 403, 401, 403, 403]);
  await visibility("public", transferredRepo);
  await access("suspended / public", transferredRepo, installationCredential, beforeSuspend, [403, 403, 401, 403, 403]);
  await visibility("private", transferredRepo);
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
  await access("deleted / private", transferredRepo, installationCredential, beforeDelete, [401, 401, 401, 401, 401]);
  await visibility("public", transferredRepo);
  await access("deleted / public", transferredRepo, installationCredential, beforeDelete, [401, 401, 401, 401, 401]);
  await visibility("private", transferredRepo);
  assert.equal(gitStatus(unaffected, otherRepo.full_name), 200);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST")).status, 404);
  assert.equal((await appApi(tokenPath(502), jwt(), "POST", { repository_ids: [demo.repo_id] })).status, 404);
  assert.equal(db.project(project).installation_id, 0);
  await change("reinstall", "installation");
  assert.equal(db.project(project).installation_id, 503);
  assert.equal((await appApi(tokenPath(503), jwt(), "POST")).status, 201);
  assert.equal(gitStatus(beforeDelete, transferredRepo), 401);
  assert.equal(gitStatus(await github.checkoutToken(503, demo.repo_id), transferredRepo), 200);

  const signInOnly = createFixture(join(mkdtempSync(join(dir, "sign-in-only-")), "state.json"));
  const client = signInOnly.github(settings);
  await visibility("public", demo.full_name, signInOnly);
  const transfer = await signInOnly.browser(new Request(`${origin}/fixture/github/lifecycle`, {
    method: "POST", headers: { origin },
    body: new URLSearchParams({ action: "transfer", account: user.login, "sign-in-only": "1" }),
  }), { deliver: () => assert.fail("Sign-in-only transfer sent a webhook") });
  assert.equal(transfer.status, 303);

  for (const repo of [transferredRepo, demo.full_name]) {
    const metadata = await client.asInstallation(501, "GET", `/repos/${repo}`);
    assert.equal(metadata.id, demo.repo_id);
    assert.equal(metadata.full_name, transferredRepo);
    assert.equal(metadata.private, false);
    const pull = await client.pull(501, repo, 42);
    assert.equal(pull.number, 42);
    assert.equal(pull.base.repo.full_name, transferredRepo);
  }
  await visibility("private", transferredRepo, signInOnly);
  for (const repo of [transferredRepo, demo.full_name]) {
    const path = `/repos/${repo}`;
    await assert.rejects(client.asInstallation(501, "GET", path), { status: 404 });
    await assert.rejects(client.pull(501, repo, 42), { status: 404 });
    const metadata = await client.asInstallation(502, "GET", path);
    assert.equal(metadata.id, demo.repo_id);
    assert.equal(metadata.full_name, transferredRepo);
    assert.equal(metadata.private, true);
    const pull = await client.pull(502, repo, 42);
    assert.equal(pull.number, 42);
    assert.equal(pull.base.repo.full_name, transferredRepo);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
