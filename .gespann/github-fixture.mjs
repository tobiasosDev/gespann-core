import { createHmac, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { checkoutTokens } from "./github-checkout-tokens.mjs";
import { renderCommentMarkdown } from "/opt/fixture/comment-renderer/comment-markdown.mjs";
import { createLifecycle, validAppJwt } from "./github-lifecycle.mjs";
import { createCiFixture } from "./github-ci-history.mjs";
import { mediaPulls } from "./fixture-media.mjs";
import { fixtureRecipe } from "./fixture-access.mjs";
import { redisDemo } from "./fixture-setup.mjs";
import { performancePr } from "./fixture-goal.mjs";
import { requestSpeedPulls } from "./fixture-request-speed.mjs";
import { beforeAfterMode, checkoutModes } from "./fixture-checkout.mjs";
import { quoteScenarios } from "./fixture-quote.mjs";
import { mixedRepairPr, repoRecipeRepairPr, setupRepairPr, startupRepairPr } from "./fixture-repair.mjs";
import { cloudEnabled, cloudIssue, cloudPath, cloudSite } from "./jira-cloud-fixture.mjs";
import { Github } from "/app/dist/server/github.js";
import { failBaseReadFile, failingDemoTestFile, readOptional } from "./restart-state.mjs";

const prefix = "/fixture/github";
const modelBenchmarkPath = `${prefix}/tobiasosDev/gespann-core/blob/main/docs/models.md`;
const owner = "acceptance-fixture";
const appSlug = "gespann-fixture";
const password = "gespann-fixture-password";
const installation = 501;
const installationToken = "fixture-installation-token";
const demoRepo = `${owner}/gespann-demo`;
const originalDemoApi = `/repos/${demoRepo}`;
const upstreamContext = "fixture/ci";
const gateLabel = { id: 601, name: "gespann" };

// Dates are relative to startup so these fixtures keep exercising both limits.
export const retentionPulls = [
  { number: 43, title: "Retained merged media", days: 30, merged: true },
  { number: 44, title: "Expired merged media", days: 100, merged: true },
  { number: 45, title: "Expired closed media", days: 20, merged: false },
].map((pull) => ({ ...pull, closed_at: new Date(Date.now() - pull.days * 86400000).toISOString() }));

export const user = { id: 1001, login: "acceptance-tester", name: "Acceptance Tester", avatar_url: "" };
export const mailUser = { id: 1003, login: "acceptance-mail", name: "Acceptance Mail", avatar_url: "" };
export const guest = { id: 1002, login: "acceptance-guest", name: "Acceptance Guest", avatar_url: "" };
export const writer = { id: 1004, login: "acceptance-writer", name: "Acceptance Writer", avatar_url: "" };
export const legacyWriter = { id: 1005, login: "acceptance-upgrade", name: "Acceptance Upgrade", avatar_url: "" };
export const onboardingUser = { id: 1006, login: "acceptance-onboarding", name: "Acceptance Onboarding", avatar_url: "" };
function permission(account) {
  if (account.id === user.id || account.id === onboardingUser.id) return "admin";
  return account.id === writer.id || account.id === legacyWriter.id ? "write" : "read";
}
const seededRepositories = [
  { id: 2001, full_name: demoRepo, private: true, default_branch: "main" },
  { id: 2002, full_name: `${owner}/extra-demo`, private: true, default_branch: "main" },
];
if (process.env.ACCEPTANCE_QUEUE_PROJECT === "1") {
  seededRepositories.push({ id: 2003, full_name: `${owner}/queue-demo`, private: true, default_branch: "main" });
  if (process.env.ACCEPTANCE_MODULE_QUEUE === "1") seededRepositories.push({ id: 2004, full_name: `${owner}/guest-demo`, private: true, default_branch: "main" });
}
if (process.env.ACCEPTANCE_REDIS === "1") seededRepositories.push(redisDemo);
export const repoAccess = seededRepositories.map((r) => ({
  role: /** @type {const} */ ("read"), repo_id: r.id, installation_id: installation, account: owner,
  full_name: r.full_name, private: r.private, default_branch: r.default_branch,
}));
export const githubAppSettings = {
  appId: "500", slug: appSlug, webhookSecret: "gespann-fixture-webhook",
  clientId: "gespann-fixture-client", clientSecret: "gespann-fixture-client-secret",
};

const html = (title, content, status = 200) => new Response(
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
  <style>
    :root {
      color-scheme: light dark;
      color: light-dark(#172033, #f0f6fc);
      background: light-dark(#fff, #0d1117);
      --border: light-dark(#d0d7de, #30363d);
    }
    body { font: 16px system-ui; max-width: 660px; margin: 4rem auto; padding: 0 1rem; }
    code { overflow-wrap: anywhere; }
    textarea, select, button { box-sizing: border-box; max-width: 100%; }
    .comment h2 { display: flow-root; }
    .comment table { border-collapse: collapse; width: 100%; }
    .comment th, .comment td { border: 1px solid var(--border); padding: 6px; }
    .comment img { max-width: 100%; height: auto; }
    .comment img[align="absmiddle"] { max-width: none; }
    .comment h2 img[align="right"] { margin-left: .25em; }
    .comment blockquote {
      color: light-dark(#57606a, #9198a1);
      border-left: 4px solid var(--border);
      margin-left: 0;
      padding-left: 1em;
    }
  </style>
  <body>${content.replaceAll('href="https://github.com/', 'href="/fixture/github/')}</body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
);
const json = (value, status = 200) => Response.json(value, { status });
const escape = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** @param {string} origin @param {any} commits @param {string} stateFile @param {{ compareDemo?: (base: string, head: string) => unknown, demoFile?: Function }} demo Probes that never compare or read demo files pass `{}`. */
export function createGithubFixture(origin, commits, stateFile, { compareDemo, demoFile }) {
  const saved = JSON.parse(readOptional(stateFile) ?? "{}");
  const repositories = seededRepositories.map((repo) => ({ ...repo }));
  const routing = process.env.ACCEPTANCE_ROUTING_PROFILE === "1" || process.env.ACCEPTANCE_MODULE_QUEUE === "1";
  const ownerCapScenario = process.env.ACCEPTANCE_JOB_CAP === "1";
  const accounts = routing || process.env.ACCEPTANCE_ALLOWLIST === "1" ? [user, guest, mailUser, writer] : [user, mailUser, writer];
  if (process.env.ACCEPTANCE_MODULE_FIRST_RUN === "1") accounts.push(onboardingUser);
  const lifecycle = createLifecycle(saved.lifecycle ?? {}, repositories, installation);
  const memberRepos = (id, account) => lifecycle.reposFor(id, account)
    .filter((repo) => account.id !== onboardingUser.id || repo.id === repoAccess[1].repo_id);
  const oauthCodes = new Map();
  const mediaClosed = new Map(saved.mediaClosed);
  const supportsIssueGoals = process.env.ACCEPTANCE_ISSUE_GOALS === "1";
  const supportsUpstreamCi = process.env.ACCEPTANCE_UPSTREAM_CI === "1";
  const supportsFork = existsSync("/app/dist/server/fork.js");
  const supportsApproval = process.env.ACCEPTANCE_COMMIT_APPROVAL === "1" || supportsFork;
  const supportsPreExisting = process.env.ACCEPTANCE_PRE_EXISTING === "1";
  const supportsBaseRetest = process.env.ACCEPTANCE_BASE_RETEST === "1";
  // Before and after pictures reuse the base retest: the built runner keeps `compare` on a check.
  const supportsBeforeAfter = supportsBaseRetest && (() => {
    try { return readFileSync("/app/dist/verify/verdict.js", "utf8").includes("COMPARE_MAX"); } catch { return false; }
  })();
  const supportsBranches = existsSync("/app/dist/server/branches.js");
  const supportsBaseTip = process.env.ACCEPTANCE_BASE_TIP === "1";
  const supportsReferences = existsSync("/app/dist/server/references.js") && existsSync("/app/dist/verify/verdict.js");
  let imagesEnabled = supportsReferences && saved.imagesEnabled === true;
  let providerChanged = saved.providerChanged === true;
  let linearNamed = saved.linearNamed === true;
  let jiraNamed = saved.jiraNamed === true;
  let cloudNamed = saved.cloudNamed !== false;
  let issueLinked = supportsIssueGoals && saved.issueLinked === true;
  const ci = createCiFixture(saved.upstreamOverride && !saved.upstreamOverrides
    ? { ...saved, upstreamOverrides: [[commits.head, saved.upstreamOverride]] }
    : saved, repositories[0].id);
  const issuePath = () => `${prefix}/${repositories[0].full_name}/issues/17`;
  const issue = {
    number: 17,
    title: "Make release notes discoverable",
    body: "Show a Release notes link to /release-notes on the demo home page.",
    get url() { return `${origin}${issuePath()}`; },
    get repository() { return { nameWithOwner: repositories[0].full_name }; },
  };
  const pulls = repositories.filter(({ id }) => routing || id === repositories[0].id || id === redisDemo.id).map((repository) => {
    const { id } = repository;
    const repo = id === repositories[0].id ? demoRepo : repository.full_name;
    const state = repo === demoRepo ? saved : (saved.otherRepos?.[repo] ?? (id === 2002 ? saved.extra : undefined) ?? {});
    const pullPath = () => `${prefix}/${repository.full_name}/pull/42`;
    return {
      get repo() { return repository.full_name; }, id, get pullPath() { return pullPath(); }, get apiRepo() { return `/repos/${repository.full_name}`; },
      checks: new Map(state.checks), comments: new Map(state.comments),
      pr: {
        number: 42, node_id: `fixture-pr-42-${id}`, title: "Show the demo PR heading",
        get body() {
          const cloud = cloudEnabled && cloudNamed && repo === demoRepo ? `\n\nFixes [${cloudIssue}](${cloudSite}/browse/${cloudIssue}).` : "";
          return `Change the heading on the fixture site to Demo PR #42.${imagesEnabled && repo === demoRepo ? "\n\nExpected design: ![Expected demo page](https://fixture-images.gespann.invalid/target.png)\n\nBefore: ![Old unrelated setup screen](https://fixture-images.gespann.invalid/before.png)" : ""}${issueLinked && repo === demoRepo ? `\n\nCloses #${issue.number}.` : ""}${linearNamed && repo === demoRepo ? "\n\nFixes ENG-12." : ""}${jiraNamed && repo === demoRepo ? "\n\nFixes FIX-42." : ""}${cloud}`;
        },
        draft: state.draft ?? false, state: "open", labels: state.labels ?? [],
        author_association: state.authorAssociation ?? "MEMBER",
        base: { sha: state.base ?? commits.base, ref: supportsBranches && state.baseRef === "release" ? "release" : "main", repo: { id, get full_name() { return repository.full_name; } } },
        head: { sha: commits.head, ref: "demo-pr-42", repo: { id: state.fork ? 3001 : id, full_name: state.fork ? "fixture-contributor/gespann-demo" : repository.full_name } },
        get html_url() { return `${origin}${pullPath()}`; },
      },
    };
  });
  const [demoPull, ...otherPulls] = pulls;
  const quotePulls = new Map(quoteScenarios.filter(({ number }) => commits.quoteHeads[number]).map((scenario) => [scenario.number, scenario]));
  const scenarioPulls = new Map([mixedRepairPr, setupRepairPr, repoRecipeRepairPr, startupRepairPr, performancePr, ...requestSpeedPulls].filter(({ number }) => commits.scenarioHeads[number]).map((scenario) => [scenario.number, scenario]));
  for (const { id, pr } of pulls) {
    ci.remember(id, commits.base);
    ci.remember(id, pr.base.sha);
    ci.remember(id, pr.head.sha, true);
  }
  for (const head of [commits.operatorHead, commits.dataHead, commits.release, ...Object.values(commits.quoteHeads), ...Object.values(commits.scenarioHeads)]) {
    ci.remember(demoPull.id, head);
  }
  for (const repo of repositories) {
    if (typeof saved.visibility?.[repo.full_name] === "boolean") repo.private = saved.visibility[repo.full_name];
  }
  const callback = `${origin}/auth/github/callback`;

  function save() {
    const temp = stateFile + ".tmp";
    const state = ({ pr, checks, comments }) => ({
      base: pr.base.sha, baseRef: pr.base.ref, draft: pr.draft, labels: pr.labels, fork: pr.head.repo.full_name !== pr.base.repo.full_name, authorAssociation: pr.author_association, checks: [...checks], comments: [...comments],
    });
    const otherRepos = Object.fromEntries(otherPulls.map((pull) => [pull.repo, state(pull)]));
    writeFileSync(temp, JSON.stringify({ ...state(demoPull), providerChanged, imagesEnabled, issueLinked, linearNamed, jiraNamed, cloudNamed, lifecycle: lifecycle.snapshot(), ...ci.snapshot(), mediaClosed: [...mediaClosed], otherRepos, visibility: Object.fromEntries(repositories.map((repo) => [repo.full_name, repo.private])) }));
    renameSync(temp, stateFile);
  }

  function mediaPull(pull) {
    const closedAt = mediaClosed.get(pull.number) ?? null;
    const pr = demoPull.pr;
    const repo = { ...pr.base.repo, id: closedAt && pull.replacement ? 2099 : pr.base.repo.id };
    return {
      ...pr, number: pull.number, title: pull.title, body: "", draft: false, labels: [],
      state: closedAt ? "closed" : "open", closed_at: closedAt, merged: false,
      base: { ...pr.base, repo }, head: { ...pr.head, repo },
      html_url: `${origin}${prefix}/${demoPull.repo}/pull/${pull.number}`,
    };
  }

  const checkout = checkoutTokens(process.env.ACCEPTANCE_STATE_DIR ?? dirname(stateFile));
  checkout.publishAccess(lifecycle.checkoutAccess());
  checkout.publishVisibility(repositories);
  let appKey;
  const tokenForInstallation = (id) => id === installation ? installationToken : `${installationToken}-${id}`;
  /*
   * Cells list REST metadata / REST content reads / HTTPS Git / GraphQL linked issues / GraphQL draft writes.
   * Old-name rows cover only REST metadata and content, resolved against the current repository.
   * The fixture reports GraphQL missing targets and denied writes as HTTP 404/403.
   * GitHub can signal these denials in the GraphQL errors array.
   * Git checkout uses a scoped installation credential. The product uses user tokens
   * for sign-in and installation listings. Personal Git and draft writes are outside
   * those product paths. Personal draft cells apply to non-authors.
   * Public visibility does not grant installation listings, scoped checkout token issuance, or write access.
   * | Repository | Anonymous | Installation with repo | Installation without repo (including after transfer/removal) | Suspended / deleted installation token | Collaborator | Removed collaborator |
   * | --- | --- | --- | --- | --- | --- | --- |
   * | Public | OK / OK / OK / 403 / 403 | OK / OK / OK / OK / OK | OK / OK / OK / OK / 403 | 403 / 403 / 401 / 403 / 403 (suspended), 401 throughout (deleted) | OK / OK / OK / OK / write required | OK / OK / OK / OK / 403 |
   * | Private | 404 / 404 / 401 / 403 / 403 | OK / OK / OK / OK / OK | 404 / 404 / 404 / 404 / 404 | 403 / 403 / 401 / 403 / 403 (suspended), 401 throughout (deleted) | OK / OK / OK / OK / write required | 404 / 404 / 404 / 404 / 404 |
   * | Public (old REST name) | OK / OK | OK / OK | OK / OK | 403 / 403 (suspended), 401 / 401 (deleted) | OK / OK | OK / OK |
   * | Private (old REST name) | 404 / 404 | OK / OK | 404 / 404 | 403 / 403 (suspended), 401 / 401 (deleted) | OK / OK | 404 / 404 |
   */
  async function api(target, options = {}) {
    const url = new URL(target);
    const method = options.method ?? "GET";
    // The injected fetch returns the result after following a repository transfer redirect.
    if (url.origin === "https://api.github.com" && method === "GET" && demoPull.repo !== demoRepo &&
        (url.pathname === originalDemoApi || url.pathname.startsWith(`${originalDemoApi}/`))) {
      url.pathname = demoPull.apiRepo + url.pathname.slice(originalDemoApi.length);
    }
    // The key policy compares pinned commits by repository id.
    const comparison = url.pathname.match(/^\/repositories\/(\d+)(\/compare\/.+)$/);
    if (method === "GET" && comparison) {
      const repo = repositories.find(({ id }) => id === Number(comparison[1]));
      if (repo) url.pathname = `/repos/${repo.full_name}${comparison[2]}`;
    }
    const path = url.pathname;
    const data = options.body === undefined ? {} : JSON.parse(options.body);

    if (url.origin === "https://github.com" && path === "/login/oauth/access_token" && method === "POST") {
      const token = oauthCodes.get(data.code);
      if (data.client_id === githubAppSettings.clientId && data.client_secret === githubAppSettings.clientSecret &&
          data.redirect_uri === callback && token) {
        oauthCodes.delete(data.code);
        return json({ access_token: token });
      }
      return json({ error_description: "Invalid fixture OAuth code" }, 400);
    }
    if (url.origin !== "https://api.github.com") return json({ message: "External requests are unavailable in the fixture" }, 404);
    const bearer = new Headers(options.headers).get("authorization");
    const tokenRequest = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    const installationLookup = method === "GET" && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(path);
    if ((installationLookup || (tokenRequest && method === "POST")) && !validAppJwt(bearer, githubAppSettings.appId, appKey)) {
      return json({ message: "Bad credentials" }, 401);
    }
    if (tokenRequest && method === "POST") {
      const id = Number(tokenRequest[1]);
      if (!lifecycle.knowsInstallation(id)) return json({ message: "Installation not found" }, 404);
      if (lifecycle.suspended(id)) return json({ message: "Installation suspended" }, 403);
      if (data.repository_ids) {
        const selected = lifecycle.reposFor(id).filter((repo) => data.repository_ids.includes(repo.id));
        if (!selected.length || selected.length !== data.repository_ids.length) return json({ message: "Repository not found" }, 404);
        return json(checkout.issue(id, selected), 201);
      }
      return json({ token: tokenForInstallation(id), expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (method === "DELETE" && path === "/installation/token") {
      return bearer?.startsWith("Bearer ") && checkout.revoke(bearer.slice(7)) ? new Response(null, { status: 204 }) : json({ message: "Invalid checkout token" }, 401);
    }
    const account = accounts.find((account) => bearer === `Bearer ${lifecycle.tokenFor(account)}`);
    if (account && method === "GET") {
      if (path === "/user") return json(account);
      if (path === "/user/installations") return json({ installations: lifecycle.installationsFor(account).filter(({ id }) => memberRepos(id, account).length) });
      const userRepos = path.match(/^\/user\/installations\/(\d+)\/repositories$/);
      if (userRepos) {
        const role = permission(account);
        const repos = memberRepos(Number(userRepos[1]), account);
        return json({ repositories: repos.map((repo) => ({ ...repo, permissions: { admin: role === "admin", push: role !== "read" } })) });
      }
    }
    const requestedInstallation = repositories.find((repo) => path === `/repos/${repo.full_name}/installation`);
    if (installationLookup) {
      const installed = requestedInstallation && lifecycle.repoInstallation(requestedInstallation);
      return installed ? json(installed) : json({ message: "Installation not found" }, 404);
    }
    const id = [installation, lifecycle.idFor(repositories[0])].find((id) => bearer === `Bearer ${tokenForInstallation(id)}`);
    if (bearer && !account && (!id || !lifecycle.knowsInstallation(id))) return json({ message: "Invalid fixture token" }, 401);
    if (id && lifecycle.suspended(id)) return json({ message: "Installation suspended" }, 403);
    const accessible = id ? lifecycle.reposFor(id) : [];
    const readable = repositories.filter((repo) =>
      !repo.private || accessible.includes(repo) ||
      (account && memberRepos(lifecycle.idFor(repo), account).includes(repo)));
    const canReadPull = (pull) => readable.some((repo) => repo.id === pull.id);
    const scopedPull = (pull) => accessible.some((repo) => repo.id === pull.id);
    if (method === "GET" && path === "/installation/repositories") {
      return id ? json({ repositories: accessible }) : json({ message: "Installation token required" }, 401);
    }
    const metadata = readable.find((repo) => path === `/repos/${repo.full_name}`);
    if (method === "GET" && metadata) return json(metadata);
    const collaborator = path.match(/^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/);
    if (method === "GET" && collaborator && accessible.some((repo) => repo.full_name === collaborator[1])) {
      const member = [...accounts, legacyWriter, guest].find((item) => item.login === collaborator[2]);
      return member && memberRepos(id, member).some((repo) => repo.full_name === collaborator[1]) ? json({ permission: permission(member), user: member }) : json({ message: "Not Found" }, 404);
    }
    const repositoryById = path.match(/^\/repositories\/(\d+)$/);
    if (method === "GET" && repositoryById) {
      const repoId = Number(repositoryById[1]);
      if (id && !repositories.some((repo) => repo.id === repoId) && process.env.GITHUB_COMPARE_TOKEN) return fetch(target, { headers: { Authorization: `Bearer ${process.env.GITHUB_COMPARE_TOKEN}`, Accept: "application/vnd.github+json" } });
      const repo = readable.find((item) => item.id === repoId);
      return repo ? json(repo) : json({ message: "Not Found" }, 404);
    }
    if (method === "POST" && path === "/graphql") {
      if (!bearer) return json({ message: "GraphQL requires authentication" }, 403);
      const draftPull = pulls.find(({ pr }) => data.variables?.id === pr.node_id);
      if (draftPull) {
        if (!canReadPull(draftPull)) return json({ message: "Pull request not found" }, 404);
        if (!scopedPull(draftPull)) return json({ message: "Installation cannot change this pull request" }, 403);
        draftPull.pr.draft = data.query.includes("convertPullRequestToDraft");
        save();
        return json({ data: { pullRequest: { isDraft: draftPull.pr.draft } } });
      }
      const { owner, name, pr: number } = data.variables ?? {};
      const linkedPull = pulls.find(({ repo, pr }) =>
        repo === `${owner}/${name}` && (pr.number === number ||
          (repo === demoPull.repo && ([46, 47].includes(number) || quotePulls.has(number) || scenarioPulls.has(number)))));
      if (linkedPull && canReadPull(linkedPull) && data.query?.includes("closingIssuesReferences")) {
        const nodes = number === demoPull.pr.number && issueLinked && linkedPull === demoPull ? [issue] : [];
        return json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes } } } } });
      }
    }
    const pull = pulls.find(({ apiRepo }) => path.startsWith(`${apiRepo}/`));
    if (!pull || !(method === "GET" ? canReadPull(pull) : scopedPull(pull))) return json({ message: `No fixture endpoint for ${method} ${path}` }, 404);
    const { apiRepo, pr, checks, comments } = pull;
    // The seeded branches were never pushed: a run's push time stays unknown, as in test/process/github.mjs.
    if (method === "GET" && path === `${apiRepo}/activity`) return json([]);
    const pullMatch = path.slice(apiRepo.length).match(/^\/pulls\/(\d+)(\/files)?$/);
    const scenarioPull = pull === demoPull && pullMatch && scenarioPulls.get(Number(pullMatch[1]));
    if (method === "GET" && scenarioPull) {
      const { number, title, body } = scenarioPull;
      const head = commits.scenarioHeads[number];
      if (pullMatch[2]) return json(compareDemo(commits.base, head));
      return json({
        ...pr, number, title, body, node_id: `fixture-pr-${number}`,
        draft: false, labels: [], author_association: "MEMBER",
        base: { ...pr.base, ref: "main", sha: commits.base },
        head: { ...pr.head, sha: head, ref: `demo-pr-${number}`, repo: pr.base.repo },
        html_url: `${origin}${prefix}/${demoPull.repo}/pull/${number}`,
      });
    }
    const quotePull = pull === demoPull && pullMatch && quotePulls.get(Number(pullMatch[1]));
    if (method === "GET" && quotePull) {
      const { number, title, expect } = quotePull;
      const head = commits.quoteHeads[number];
      if (pullMatch[2]) return json(compareDemo(commits.base, head));
      return json({
        ...pr, number, title, body: `Open /quote on the demo site. ${expect}`, node_id: `fixture-pr-${number}`,
        draft: false, labels: [], author_association: "MEMBER",
        base: { ...pr.base, ref: "main", sha: commits.base },
        head: { ...pr.head, sha: head, ref: `demo-pr-${number}`, repo: pr.base.repo },
        html_url: `${origin}${prefix}/${demoPull.repo}/pull/${number}`,
      });
    }
    if (method === "GET" && path === `${apiRepo}/pulls/41` && pull === demoPull) return json({ number: 41, title: "Show a welcome heading", state: "closed", merged: true, merged_at: "2026-11-20T12:00:00.000Z", html_url: `${origin}${prefix}/${demoPull.repo}/pull/41`, base: pr.base, head: pr.head });
    const media = pull === demoPull && mediaPulls.find(({ number }) => path === `${apiRepo}/pulls/${number}`);
    if (method === "GET" && media) return json(mediaPull(media));
    const historical = pull === demoPull && retentionPulls.find((item) => path === `${apiRepo}/pulls/${item.number}`);
    if (method === "GET" && historical) return json({ ...historical, state: "closed", merged_at: historical.merged ? historical.closed_at : null, html_url: `${origin}${prefix}/${demoPull.repo}/pull/${historical.number}`, base: pr.base, head: pr.head });
    if (pull === demoPull && process.env.ACCEPTANCE_DATA_REPAIR === "1" && method === "GET" && path === `${apiRepo}/pulls/47`) return json({
      ...pr, number: 47, node_id: "fixture-pr-47", title: "Show a stored release record",
      body: "Show the stored releases Demo 47 as published and Demo 48 as draft on the release page.",
      base: { ...pr.base, sha: commits.base }, head: { ...pr.head, sha: commits.dataHead, ref: "demo-pr-47", repo: pr.base.repo },
      html_url: `${origin}${prefix}/${demoPull.repo}/pull/47`,
    });
    if (pull === demoPull && method === "GET" && path === `${apiRepo}/pulls/47/files`) return json([{ filename: "release-47.mjs" }]);
    if (pull === demoPull && method === "GET" && path === `${apiRepo}/pulls/46`) return json({
      ...pr, number: 46, node_id: "fixture-pr-46", title: "Default signups to closed",
      body: "Add SIGNUPS_ENABLED as an operator setting. Signups are closed by default; an installation operator can set it to 1 to allow signups.",
      base: { ...pr.base, sha: commits.base }, head: { ...pr.head, sha: commits.operatorHead, ref: "demo-pr-46", repo: pr.base.repo },
      html_url: `${origin}${prefix}/${demoPull.repo}/pull/46`,
    });
    if (pull === demoPull && method === "GET" && path === `${apiRepo}/pulls/46/files`) return json([{ filename: "operator-settings.mjs" }]);
    if (method === "GET" && path === `${apiRepo}/issues/42` && supportsReferences) return json({ body_html: imagesEnabled ? '<p>Expected design:</p><img alt="Expected demo page" src="https://fixture-images.gespann.invalid/target.png"><p>Before:</p><img alt="Old unrelated setup screen" src="https://fixture-images.gespann.invalid/before.png">' : "" });
    if (supportsBranches && method === "GET" && path === `${apiRepo}/branches`) {
      if (scopedPull(pull) && process.env.GITHUB_COMPARE_TOKEN) return fetch(url.href, { headers: { Authorization: `Bearer ${process.env.GITHUB_COMPARE_TOKEN}`, Accept: "application/vnd.github+json" } });
      return json(Number(url.searchParams.get("page") ?? 1) === 1 ? [{ name: "main" }, { name: "release" }] : []);
    }
    if (method === "GET" && path === `${apiRepo}/pulls/42`) return json(pr);
    if (method === "GET" && path === `${apiRepo}/pulls/42/files`) return json([{ filename: "index.html" }, ...(providerChanged ? [{ filename: "provider-client.mjs" }] : [])]);
    const compare = path.slice(apiRepo.length).match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
    if (method === "GET" && compare) {
      if (scopedPull(pull) && process.env.GITHUB_COMPARE_TOKEN) return fetch(url.href, { headers: { Authorization: `Bearer ${process.env.GITHUB_COMPARE_TOKEN}`, Accept: "application/vnd.github+json" } });
      try { return json({ files: compareDemo(compare[1], compare[2]) }); }
      catch { return json({ message: "Not Found" }, 404); }
    }
    const ciPath = path.slice(apiRepo.length).match(/^\/commits\/([^/]+)\/(status|statuses|check-runs)$/);
    if (method === "GET" && ciPath) {
      const upstream = (pull === demoPull || routing || pull.id === redisDemo.id) && (supportsUpstreamCi || ownerCapScenario);
      ci.remember(pull.id, pr.base.sha);
      const ref = ciPath[1];
      const head = ref === pr.head.ref ? pr.head.sha : ref === pr.base.ref ? pr.base.sha : ref;
      return ci.read(url, pull.id, head, ciPath[2], checks, appSlug, upstream);
    }
    if (method === "POST" && path === `${apiRepo}/check-runs`) {
      const id = checks.size + 1;
      checks.set(id, data);
      save();
      return json({ id }, 201);
    }
    if (method === "PATCH" && path.startsWith(`${apiRepo}/check-runs/`)) {
      const id = Number(path.split("/").at(-1));
      if (checks.has(id)) {
        checks.set(id, { ...checks.get(id), ...data });
        save();
        return json({ id });
      }
    }
    const commentPr = path.slice(apiRepo.length).match(/^\/issues\/(\d+)\/comments$/);
    const commentNumber = Number(commentPr?.[1]);
    const isScenarioComment = pull === demoPull && scenarioPulls.has(commentNumber);
    if (method === "POST" && commentPr && ([42, 46, 47].includes(commentNumber) || isScenarioComment || (pull === demoPull && quotePulls.has(commentNumber)))) {
      const id = comments.size + 1;
      comments.set(id, isScenarioComment ? { pr: commentNumber, body: data.body } : data.body);
      save();
      return json({ id }, 201);
    }
    if (method === "PATCH" && path.startsWith(`${apiRepo}/issues/comments/`)) {
      const id = Number(path.split("/").at(-1));
      if (comments.has(id)) {
        const previous = comments.get(id);
        comments.set(id, previous?.pr ? { ...previous, body: data.body } : data.body);
        save();
        return json({ id });
      }
    }
    return json({ message: `No fixture endpoint for ${method} ${path}` }, 404);
  }

  function loginForm(state, error = "") {
    return html("Sign in to the GitHub fixture", `
      <h1>Sign in to the GitHub fixture</h1><p>Fixture logins: ${accounts.map(({ login }) => login).join(", ")}.</p>
      ${error ? `<p role="alert">${error}</p>` : ""}
      <form method="post" action="${prefix}/login/oauth/authorize">
        <input type="hidden" name="state" value="${state}">
        <p><label>Username <input name="username" autocomplete="username" required autofocus></label></p>
        <p><label>Password <input name="password" type="password" autocomplete="current-password" required></label></p>
        <button type="submit">Sign in</button>
      </form>`, error ? 401 : 200);
  }

  function webhook(event, pull, payload, installationId = lifecycle.idFor(pull)) {
    const body = JSON.stringify({
      repository: { id: pull.id, full_name: pull.repo, private: repositories.find((repo) => repo.id === pull.id)?.private },
      sender: { ...(payload.comment?.user ?? user), type: "User" },
      installation: { id: installationId },
      ...payload,
    });
    const signature = createHmac("sha256", githubAppSettings.webhookSecret).update(body).digest("hex");
    return new Request(`${origin}/github/webhook`, {
      method: "POST", body,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": randomUUID(),
        "x-hub-signature-256": `sha256=${signature}`,
      },
    });
  }

  /** @param {any} request @param {{ deliver?: Function, pushDemoHead?: Function, pushScanHead?: Function, demoMain?: Function, advanceDemoMain?: Function, mediaFixture?: any }} hooks Probes pass only the hooks they use. */
  async function browser(request, { deliver, pushDemoHead, pushScanHead, demoMain, advanceDemoMain, mediaFixture }) {
    const { pathname, searchParams, search } = new URL(request.url);
    const oldPullPrefix = `${prefix}/${demoRepo}/pull/`;
    if (demoPull.repo !== demoRepo && pathname.startsWith(oldPullPrefix)) {
      return Response.redirect(`${origin}${prefix}/${demoPull.repo}/pull/${pathname.slice(oldPullPrefix.length)}${search}`, 308);
    }
    const media = mediaFixture && mediaPulls.find(({ number }) => pathname === `${prefix}/${demoPull.repo}/pull/${number}`);
    if (media) {
      if (request.method === "POST") {
        if (request.headers.get("origin") !== origin) return new Response("Invalid origin", { status: 403 });
        const action = (await request.formData()).get("action");
        if (action === "seed" && !mediaClosed.has(media.number)) mediaFixture.seed(media);
        else if (action === "close" && mediaFixture.describe(media.number)) {
          mediaClosed.set(media.number, new Date(Date.now() - 20 * 86_400_000).toISOString());
          save();
          const pr = mediaPull(media);
          const response = await deliver(webhook("pull_request", { id: pr.base.repo.id, repo: demoPull.repo }, {
            action: "closed", number: media.number, pull_request: pr,
          }, lifecycle.idFor(demoPull)));
          if (!response.ok) return new Response("The app rejected the fixture webhook.", { status: 502 });
          await mediaFixture.sweep();
        } else return new Response("Seed the aged run first", { status: 409 });
        return Response.redirect(`${origin}${pathname}`, 303);
      }
      const run = mediaFixture.describe(media.number);
      const pr = mediaPull(media);
      return html(media.title, `<h1>#${media.number} ${media.title}</h1>
        <p>GitHub reports ${pr.state} for repository ID ${pr.base.repo.id}.</p>
        ${run ? `<p>Media files still on disk: ${run.files.map(escape).join(", ") || "none"}.</p>
          <p><a href="/runs/${run.id}">Cancelled run</a></p>` : ""}
        <form method="post">${run ? (pr.state === "open" ? '<button name="action" value="close">Send aged closure and sweep media</button>' : "")
          : '<button name="action" value="seed">Seed cancelled run with unpublished media</button>'}</form>`);
    }
    const scenarioPull = pathname.startsWith(`${prefix}/${demoPull.repo}/pull/`) && scenarioPulls.get(Number(pathname.split("/").at(-1)));
    if (scenarioPull && request.method === "GET") {
      const { number, title, body } = scenarioPull;
      const checks = [...demoPull.checks.values()].filter((check) => check.head_sha === commits.scenarioHeads[number]);
      const comments = [...demoPull.comments.values()].filter((comment) => comment.pr === number);
      return html(`Fixture pull request #${number}`, `<h1>#${number} ${escape(title)}</h1>${renderCommentMarkdown(body)}
        <p><a href="/projects/1/runs">Test PR #${number} in Runs</a></p><h2>Checks</h2>
        ${checks.map((check) => `<p>${escape(check.name)}: ${escape(check.conclusion ?? check.status ?? "pending")}</p>${check.output?.title ? `<p>${escape(check.output.title)}</p>` : ""}`).join("") || "<p>No checks yet.</p>"}
        <h2>Comments</h2>${comments.map(({ body }) => `<div class="comment">${renderCommentMarkdown(body)}</div>`).join("") || "<p>No comments yet.</p>"}`);
    }
    const quotePull = pathname.startsWith(`${prefix}/${demoPull.repo}/pull/`) && quotePulls.get(Number(pathname.split("/").at(-1)));
    if (quotePull && request.method === "GET") {
      const { number, title, expect } = quotePull;
      const checks = [...demoPull.checks.values()].filter((check) => check.head_sha === commits.quoteHeads[number]);
      return html(`Fixture pull request #${number}`, `<h1>#${number} ${title}</h1><p>${expect}</p>
        <p><a href="/projects/1/runs">Test PR #${number} in Runs</a></p><h2>Checks</h2>
        ${checks.map((check) => `<p>${escape(check.name)}: ${escape(check.conclusion ?? check.status ?? "pending")}</p>`).join("") || "<p>No checks yet.</p>"}`);
    }
    if (pathname === `${prefix}/${demoPull.repo}/pull/47` && request.method === "GET" && process.env.ACCEPTANCE_DATA_REPAIR === "1") {
      return html("Fixture pull request #47", `<h1>#47 Show a stored release record</h1><p>Show Demo 47 as published and Demo 48 as draft.</p><a href="/projects/1/runs">Test PR #47 in Runs</a><h2>Checks</h2>${[...demoPull.checks.values()].filter((check) => check.head_sha === commits.dataHead).map((check) => `<p>${escape(check.name)}: ${escape(check.conclusion ?? check.status ?? "pending")}</p>`).join("") || "<p>No checks yet.</p>"}<h2>Comments</h2>${[...demoPull.comments.values()].filter((comment) => typeof comment === "string" && comment.includes("Demo 47")).map((comment) => `<div class="comment">${renderCommentMarkdown(comment)}</div>`).join("") || "<p>No comments yet.</p>"}`);
    }
    if (pathname === `${prefix}/${demoPull.repo}/pull/46` && request.method === "GET") {
      return html("Fixture pull request #46", `<h1>#46 Default signups to closed</h1><p>Operator setting SIGNUPS_ENABLED defaults to off; the signup page should show Signups closed. An installation operator may set it to 1.</p><p>Base: ${commits.base}</p><p>Head: ${commits.operatorHead}</p><a href="/projects/1/runs">Test PR #46 in Runs</a>
      <h2>Checks</h2>${[...demoPull.checks.values()].filter((check) => check.head_sha === commits.operatorHead).map((check) => `<p>${escape(check.name)}: ${escape(check.conclusion ?? check.status ?? "pending")}</p>`).join("") || "<p>No checks yet.</p>"}
      <h2>Comments</h2>${[...demoPull.comments.values()].filter((comment) => typeof comment === "string" && comment.includes("Signups are closed by default")).map((comment) => `<div class="comment">${renderCommentMarkdown(comment)}</div>`).join("") || "<p>No comments yet.</p>"}`);
    }
    if (pathname === modelBenchmarkPath && (request.method === "GET" || request.method === "HEAD")) {
      const benchmark = readOptional("/app/docs/models.md");
      if (benchmark !== null) {
        return new Response(request.method === "HEAD" ? null : benchmark, {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
    }
    if (pathname === `${prefix}/links.js`) {
      return new Response(readFileSync("/acceptance/links.js"), {
        headers: { "Content-Type": "application/javascript; charset=utf-8" },
      });
    }
    if (pathname === `${prefix}/login/oauth/authorize`) {
      if (request.method === "GET") {
        const state = searchParams.get("state") ?? "";
        if (/^[a-f0-9]{32}$/.test(state) && searchParams.get("client_id") === githubAppSettings.clientId &&
            searchParams.get("redirect_uri") === callback) return loginForm(state);
      }
      if (request.method === "POST") {
        const form = await request.formData();
        const state = form.get("state");
        if (typeof state === "string" && /^[a-f0-9]{32}$/.test(state)) {
          const account = accounts.find(({ login }) => login === form.get("username"));
          if (!account || form.get("password") !== password) {
            return loginForm(state, "Use a fixture login and its fixture password.");
          }
          const code = randomBytes(24).toString("hex");
          oauthCodes.set(code, lifecycle.tokenFor(account));
          setTimeout(() => oauthCodes.delete(code), 600_000).unref();
          const url = new URL(callback);
          url.searchParams.set("code", code);
          url.searchParams.set("state", state);
          return Response.redirect(url, 303);
        }
      }
      return new Response("Invalid OAuth request", { status: 400 });
    }
    if (pathname === `${prefix}/lifecycle`) {
      const path = `${prefix}/lifecycle`;
      const repo = repositories[0];
      if (request.method === "POST") {
        if (request.headers.get("origin") !== origin) return new Response("Invalid origin", { status: 403 });
        const form = await request.formData();
        const account = accounts.find(({ login }) => login === form.get("account"));
        const action = form.get("action");
        if (!account) return new Response("Choose a fixture account", { status: 400 });
        const fork = demoPull.pr.head.repo.full_name !== demoPull.repo;
        const change = lifecycle.change(action, account);
        if (!change) return new Response("This lifecycle action is unavailable in the current state", { status: 409 });
        if (action === "suspend" || action === "delete") checkout.revokeInstallation(change.installation);
        if (!fork) demoPull.pr.head.repo.full_name = repo.full_name;
        save();
        checkout.publishAccess(lifecycle.checkoutAccess());
        if (action === "transfer") checkout.publishVisibility(repositories);
        if (action !== "transfer" || !form.has("sign-in-only")) {
          const response = await deliver(webhook(change.event, demoPull, change.payload, change.installation));
          if (!response.ok) return new Response("The app rejected the fixture webhook.", { status: 502 });
        }
        return Response.redirect(`${origin}${path}`, 303);
      }
      const state = lifecycle.snapshot();
      const choices = [
        ["revoke", "Revoke GitHub authorisation"],
        ["remove-member", "Remove member repository access"], ["restore-member", "Restore member repository access"],
        ["remove-repository", "Remove repository from installation"], ["restore-repository", "Restore repository to installation"],
        ["transfer", "Transfer repository to fixture-transferred"],
        ["suspend", "Suspend transferred installation"], ["unsuspend", "Unsuspend transferred installation"],
        ["delete", "Delete transferred installation"], ["reinstall", "Reinstall App on transferred repository"],
      ];
      return html("Repository lifecycle", `<h1>Repository lifecycle</h1>
        <p>${escape(repo.full_name)} (${repo.id}), default branch ${escape(repo.default_branch)}.
        Installation ${state.demoInstallation}: ${state.state}.</p>
        <form method="post" action="${path}">
        <label>Fixture account <select name="account">${accounts.map(({ login }) => `<option>${escape(login)}</option>`).join("")}</select></label>
        <p><label><input type="checkbox" name="sign-in-only"> Transfer without sending a webhook</label></p>
        ${choices.map(([value, label]) => `<p><button name="action" value="${value}">${label}</button></p>`).join("")}</form>
        <p><a href="${demoPull.pullPath}">Demo PR #42</a></p>`);
    }
    if (pathname === `${prefix}/visibility`) {
      if (request.method === "POST") {
        if (request.headers.get("origin") !== origin) return new Response("Invalid origin", { status: 403 });
        const form = await request.formData();
        const repo = repositories.find((item) => item.full_name === form.get("repo"));
        const visibility = form.get("visibility");
        const action = form.get("action");
        if (!repo || !["public", "private"].includes(visibility) || !["change", "webhook"].includes(action)) return new Response("Invalid visibility action", { status: 400 });
        repo.private = visibility === "private";
        checkout.publishVisibility(repositories);
        save();
        if (action === "webhook") {
          const response = await deliver(webhook("repository", { id: repo.id, repo: repo.full_name }, { action: "edited" }));
          if (!response.ok) return new Response("The app rejected the fixture webhook.", { status: 502 });
        }
        return Response.redirect(`${origin}${prefix}/visibility`, 303);
      }
      return html("Repository visibility", `<h1>Repository visibility</h1>
        <p>Change only affects the GitHub fixture until the next sign-in. Change and send webhook also delivers a signed repository event immediately.</p>
        ${repositories.map((repo) => `<form method="post" action="${prefix}/visibility"><h2>${escape(repo.full_name)}</h2>
          <p>Fixture visibility: ${repo.private ? "private" : "public"}</p><input type="hidden" name="repo" value="${escape(repo.full_name)}">
          <label>Visibility <select name="visibility"><option value="private"${repo.private ? " selected" : ""}>private</option><option value="public"${repo.private ? "" : " selected"}>public</option></select></label>
          <button name="action" value="change">Change for next sign-in</button><button name="action" value="webhook">Change and send webhook</button></form>`).join("")}
        <p><a href="/fixture/server-module">Server module records</a></p>`);
    }
    if (pathname === issuePath() && supportsIssueGoals) {
      return html(`Fixture issue #${issue.number}`, `
        <p>${demoPull.repo}</p><h1>#${issue.number} ${escape(issue.title)}</h1><p>${escape(issue.body)}</p>
        <a href="${demoPull.pullPath}">Pull request #42</a>`);
    }
    if (pathname === `${prefix}/${demoPull.repo}/pull/41`) return html("Merged PR #41", "<h1>Show a welcome heading</h1><p>Merged PR #41 on 2026-11-20</p><p>The demo page now shows a clear welcome heading.</p>");
    const blob = pathname.match(/^\/fixture\/github\/(?:acceptance-fixture|fixture-contributor)\/gespann-demo\/blob\/([a-f0-9]{40})\/(.+)$/);
    if (blob) {
      try {
        const lines = demoFile(blob[1], decodeURIComponent(blob[2])).split("\n");
        return html("Fixture source", `<h1>${escape(blob[2])}</h1><p>Commit ${escape(blob[1])}</p><pre>${lines.map((line, i) => `<span id="L${i + 1}">${i + 1} ${escape(line)}</span>`).join("\n")}</pre>`);
      } catch { return html("File not found", "<h1>File not found</h1>", 404); }
    }
    const pull = pulls.find(({ pullPath }) => pathname === pullPath);
    if (pull) {
      const { repo, pullPath, pr, checks, comments } = pull;
      const hasJiraControl = process.env.ACCEPTANCE_JIRA === "1" && pull === demoPull;
      const hasCloudControl = cloudEnabled && pull === demoPull;
      const hasLinearControl = process.env.ACCEPTANCE_LINEAR === "1" && pull === demoPull;
      const hasIssueControl = supportsIssueGoals && pull === demoPull;
      const hasUpstreamControl = supportsUpstreamCi && pull === demoPull;
      const hasApprovalControl = supportsApproval && pull === demoPull;
      const hasPreExistingControl = supportsPreExisting && pull === demoPull;
      const testModes = [];
      if (hasApprovalControl) testModes.push({
        action: "fail", mode: "1", description: "Requires a Release notes link", button: "Use failing test",
      });
      if (hasPreExistingControl) testModes.push({
        action: checkoutModes.matching, mode: checkoutModes.matching,
        description: "Checkout failure already on main", button: "Use pre-existing checkout failure",
      });
      if (hasPreExistingControl && supportsBaseRetest) testModes.push(
        {
          action: checkoutModes.basePasses, mode: checkoutModes.basePasses,
          description: "Checkout passes on main", button: "Use checkout failure that passes on main",
        },
        {
          action: checkoutModes.focus, mode: checkoutModes.focus,
          description: "Focused checkout failure with a pre-existing claim", button: "Use focused checkout failure",
        },
      );
      if (hasPreExistingControl && supportsBeforeAfter) testModes.push({
        action: beforeAfterMode, mode: beforeAfterMode,
        description: "Heading check with a before picture from main", button: "Use before and after heading",
      });
      const hasTestControl = testModes.length > 0;
      const hasBranchControl = supportsBranches && pull === demoPull;
      const hasBaseControl = supportsBaseTip && pull === demoPull;
      const hasAccessControl = pull === demoPull && fixtureRecipe().includes("DEMO_PROVIDER_KEY");
      const hasSizeControl = pull === demoPull && existsSync("/app/dist/verify/sizes.js") && existsSync("/app/dist/verify/flags.js");
      const labeled = pr.labels.some(({ name }) => name === gateLabel.name);
      if (request.method === "POST") {
        if (!hasJiraControl && !hasCloudControl && !hasLinearControl && !hasIssueControl && !hasUpstreamControl && !hasTestControl && !hasBaseControl && !hasAccessControl && !hasSizeControl && !hasBranchControl) return new Response("Controls are unavailable for this fixture PR.", { status: 404 });
        if (request.headers.get("origin") !== origin) return new Response("Invalid origin", { status: 403 });
        const form = await request.formData();
        const imageAction = form.get("images");
        const issueAction = form.get("issue");
        const upstreamAction = form.get("upstream-ci");
        const labelAction = form.get("label");
        const draftAction = form.get("draft");
        const testAction = form.get("test");
        const selectedTest = testModes.find(({ action }) => action === testAction);
        const baseAction = form.get("base");
        let delivery;
        if (hasBranchControl && ["opened", "edited"].includes(form.get("branch-event")) && ["main", "release"].includes(form.get("target-branch"))) {
          const previous = pr.base.ref;
          const next = form.get("target-branch");
          if (form.get("branch-event") === "edited" && previous === next) return new Response("Choose a different target branch for an edited event.", { status: 400 });
          pr.base.ref = next;
          pr.base.sha = next === "main" ? demoMain() : commits.release;
          ci.remember(pull.id, pr.base.sha);
          delivery = webhook("pull_request", pull, { action: form.get("branch-event"), number: pr.number, pull_request: pr, ...(form.get("branch-event") === "edited" ? { changes: { base: { ref: { from: previous } } } } : {}) });
        } else if (supportsFork && pull === demoPull && ["branch", "trusted", "untrusted"].includes(form.get("fork"))) {
          const mode = form.get("fork");
          pr.head.repo.full_name = mode === "branch" ? repo : "fixture-contributor/gespann-demo";
          pr.head.repo.id = mode === "branch" ? pull.id : 3001;
          pr.author_association = mode === "untrusted" ? "CONTRIBUTOR" : "MEMBER";
          delivery = webhook("pull_request", pull, { action: "opened", number: pr.number, pull_request: pr });
        } else if (supportsFork && existsSync("/app/dist/server/scan.js") && pull === demoPull && ["clean", "suspicious", "malicious"].includes(form.get("scan"))) {
          const before = pr.head.sha;
          pr.head.sha = pushScanHead(before, form.get("scan"));
          ci.remember(pull.id, pr.head.sha, true);
          delivery = webhook("pull_request", pull, { action: "synchronize", number: pr.number, before, after: pr.head.sha, pull_request: pr });
        } else if (hasJiraControl && ["name", "unname"].includes(form.get("jira"))) {
          jiraNamed = form.get("jira") === "name";
        } else if (hasCloudControl && ["name", "unname"].includes(form.get("jira-cloud"))) {
          cloudNamed = form.get("jira-cloud") === "name";
        } else if (hasLinearControl && ["name", "unname"].includes(form.get("linear"))) {
          linearNamed = form.get("linear") === "name";
        } else if (supportsReferences && (imageAction === "enable" || imageAction === "disable")) {
          imagesEnabled = imageAction === "enable";
          save();
        } else if (hasIssueControl && (issueAction === "link" || issueAction === "unlink")) {
          issueLinked = issueAction === "link";
        } else if (hasUpstreamControl && ["pending", "success", "failure", "reset", "limit"].includes(upstreamAction)) {
          const head = form.get("head");
          if (head !== pr.head.sha) {
            return html("PR head changed", `<p>The head of PR #42 changed. <a href="${pullPath}">Reload the pull request</a> to update upstream CI for the new head.</p>`, 409);
          }
          ci.update(pull.id, head, upstreamAction);
          if (upstreamAction !== "limit") {
            delivery = webhook("status", pull, { sha: head, state: ci.state(pull.id, head), context: upstreamContext });
          }
        } else if (hasApprovalControl && form.has("comment")) {
          const body = form.get("comment");
          if (typeof body !== "string" || !body.trim() || body.length > 10_000) {
            return new Response("Enter a comment of 1 to 10,000 characters.", { status: 400 });
          }
          const id = comments.size + 1;
          const contributor = supportsFork && form.get("association") === "CONTRIBUTOR";
          const author = contributor ? guest : user;
          comments.set(id, { body, author: author.login });
          delivery = webhook("issue_comment", pull, {
            action: "created", issue: { number: pr.number, pull_request: { html_url: pr.html_url } },
            comment: { id, body, user: author, author_association: contributor ? "CONTRIBUTOR" : "MEMBER" },
          });
        } else if (hasApprovalControl && ["add", "remove"].includes(labelAction)) {
          const add = labelAction === "add";
          if (add !== pr.labels.some(({ name }) => name === gateLabel.name)) {
            pr.labels = add ? [...pr.labels, gateLabel] : pr.labels.filter(({ name }) => name !== gateLabel.name);
            delivery = webhook("pull_request", pull, { action: add ? "labeled" : "unlabeled", number: pr.number, pull_request: pr, label: gateLabel });
          }
        } else if (hasApprovalControl && ["convert_to_draft", "ready_for_review"].includes(draftAction)) {
          const draft = draftAction === "convert_to_draft";
          if (draft !== pr.draft) {
            pr.draft = draft;
            delivery = webhook("pull_request", pull, { action: draftAction, number: pr.number, pull_request: pr });
          }
        } else if (hasBaseControl && baseAction === "advance") {
          // Persist the GitHub snapshot before moving the Git ref, so app restarts also see the old base.
          save();
          advanceDemoMain();
          return Response.redirect(`${origin}${pullPath}`, 303);
        } else if (hasBaseControl && (baseAction === "arm" || baseAction === "disarm")) {
          if (baseAction === "arm") writeFileSync(failBaseReadFile, "1");
          else rmSync(failBaseReadFile, { force: true });
        } else if (hasSizeControl && ["without", "with"].includes(form.get("fixture-flag"))) {
          const before = pr.head.sha;
          pr.head.sha = pushDemoHead(before, false, form.get("fixture-flag"));
          ci.remember(pull.id, pr.head.sha, true);
          delivery = webhook("pull_request", pull, { action: "synchronize", number: pr.number, before, after: pr.head.sha, pull_request: pr });
        } else if (hasAccessControl && form.get("push") === "provider") {
          const before = pr.head.sha;
          pr.head.sha = pushDemoHead(before, true);
          ci.remember(pull.id, pr.head.sha, true);
          providerChanged = true;
          delivery = webhook("pull_request", pull, { action: "synchronize", number: pr.number, before, after: pr.head.sha, pull_request: pr });
        } else if (hasApprovalControl && form.get("push") === "head") {
          const before = pr.head.sha;
          pr.head.sha = pushDemoHead(before);
          ci.remember(pull.id, pr.head.sha, true);
          if (hasBaseControl && pr.base.ref === "main") pr.base.sha = demoMain();
          ci.remember(pull.id, pr.base.sha);
          delivery = webhook("pull_request", pull, { action: "synchronize", number: pr.number, before, after: pr.head.sha, pull_request: pr });
        } else if (selectedTest) {
          writeFileSync(failingDemoTestFile, selectedTest.mode);
        } else if (hasTestControl && testAction === "default") {
          rmSync(failingDemoTestFile, { force: true });
        } else {
          return new Response("Unknown fixture action", { status: 400 });
        }
        save();
        if (delivery && !(await deliver(delivery)).ok) {
          return new Response("The app rejected the fixture webhook.", { status: 502 });
        }
        return Response.redirect(`${origin}${pullPath}`, 303);
      }
      const issueControl = hasIssueControl ? `<form method="post" action="${pullPath}">
        <button name="issue" value="${issueLinked ? "unlink" : "link"}">${issueLinked ? "Disable" : "Enable"} closing issue for PR #42</button>
        </form>` : "";
      const upstreamControl = hasUpstreamControl ? `<form method="post" action="${pullPath}">
        <input type="hidden" name="head" value="${pr.head.sha}">
        <button name="upstream-ci" value="pending">Report pending upstream CI</button>
        <button name="upstream-ci" value="success">Mark upstream CI successful</button>
        <button name="upstream-ci" value="failure">Mark upstream CI failed</button>
        <button name="upstream-ci" value="limit">Rate limit CI reads for 15 seconds</button>
        <button name="upstream-ci" value="reset">Reset upstream CI</button>
        </form>` : "";
      const testMode = hasTestControl && readOptional(failingDemoTestFile);
      const testDescription = testModes.find(({ mode }) => mode === testMode)?.description ?? "Default heading check";
      const baseReadArmed = hasBaseControl && readOptional(failBaseReadFile);
      const baseControls = hasBaseControl ? `<section><h2>Base branch fixture</h2>
        <dl><dt>GitHub reports base main at</dt><dd><code>${pr.base.sha}</code></dd>
        <dt>Git remote main is at</dt><dd><code>${demoMain()}</code></dd></dl>
        <form method="post" action="${pullPath}">
        <p>Advancing remote main leaves this PR's head and reported base at their current commits.</p>
        <button name="base" value="advance">Advance remote main</button>
        </form>
        <form method="post" action="${pullPath}">
        <p>${baseReadArmed ? "Armed for the next demo PR #42 run." : "Base lookup is available."}</p>
        <button name="base" value="${baseReadArmed ? "disarm" : "arm"}">${baseReadArmed ? "Disarm base lookup failure" : "Fail next PR #42 base lookup"}</button>
        </form>
        <p><a href="/projects/1/runs">Demo project runs</a></p></section>` : "";
      const prControls = hasApprovalControl ? `<form method="post" action="${pullPath}">
        <button name="label" value="${labeled ? "remove" : "add"}">${labeled ? "Remove" : "Add"} gespann label</button>
        <button name="draft" value="${pr.draft ? "ready_for_review" : "convert_to_draft"}">${pr.draft ? "Ready for review" : "Convert to draft"}</button>
        <button name="push" value="head">Push new head</button>
        </form>` : "";
      const testControls = hasTestControl ? `<form method="post" action="${pullPath}">
        <p>Fixture test: ${testDescription}</p>
        ${testModes.filter(({ mode }) => mode !== testMode).map(({ action, button }) => `<button name="test" value="${action}">${button}</button>`).join("\n")}
        ${testMode ? '<button name="test" value="default">Restore default test</button>' : ""}
        </form>` : "";
      const commentForm = hasApprovalControl ? `<form method="post" action="${pullPath}">
        <p><label>Comment as ${user.login}<br><textarea name="comment" rows="4" cols="45" maxlength="10000" required></textarea></label></p>
        ${supportsFork ? '<label>Comment author <select name="association"><option value="MEMBER">Maintainer</option><option value="CONTRIBUTOR">Untrusted contributor</option></select></label>' : ""}
        <button type="submit">Post comment</button>
        </form>` : "";
      const upstream = pull === demoPull && (supportsUpstreamCi || ownerCapScenario) ? ci.state(pull.id, pr.head.sha) : null;
      const upstreamRow = upstream ? `<li><strong>${upstreamContext}</strong> ${upstream}${upstream === "pending" ? "" : " · completed"}</li>` : "";
      const checkRows = [...checks].reverse();
      const renderChecks = (entries) => entries.map(([id, check]) => {
        const details = new URL(check.details_url).pathname;
        const { title, summary } = check.output ?? {};
        return `<li id="check-${id}"><strong>${escape(check.name)}</strong> ${escape(check.conclusion ?? check.status)}
          ${check.conclusion ? `· ${escape(check.status)}` : ""}
          <a href="#check-${id}">Check #${id}</a> · <a href="${escape(details)}">${details === "/" ? "Open gespann" : "View run"}</a>
          ${hasApprovalControl ? `· <code>${escape(check.head_sha.slice(0, 12))}</code>` : ""}
          ${title ? `<p>${escape(title)}</p>` : ""}
          ${summary && summary !== title ? `<div class="comment">${renderCommentMarkdown(summary)}</div>` : ""}</li>`;
      }).join("");
      const rows = renderChecks(checkRows.filter(([, check]) => check.head_sha === pr.head.sha));
      const previousRows = renderChecks(checkRows.filter(([, check]) => check.head_sha !== pr.head.sha));
      const commentRows = [...comments.values()].filter((comment) => !comment.pr).map((comment) => {
        const { body, author } = typeof comment === "string" ? { body: comment } : comment;
        return `<li>${author ? `<strong>${escape(author)}</strong>` : ""}<div class="comment">${renderCommentMarkdown(body)}</div></li>`;
      }).join("");
      return html("Fixture pull request #42", `
        <p>${repo}</p><h1>#42 ${pr.title}</h1><p>${pr.draft ? "Draft" : "Open"}</p>
        <p>${escape(pr.body.split("\n")[0])}</p>
        ${hasApprovalControl || hasUpstreamControl || hasBaseControl ? `<p>Head <code>${pr.head.sha}</code>${hasApprovalControl ? ` · Labels: ${pr.labels.map(({ name }) => escape(name)).join(", ") || "None"}` : ""}</p>` : ""}
        ${hasBranchControl ? `<section><h2>Target branch fixture</h2><p>PR #42 targets <strong>${escape(pr.base.ref)}</strong> at <code>${escape(pr.base.sha)}</code>.</p><form method="post" action="${pullPath}"><label>Target branch <select name="target-branch"><option value="main"${pr.base.ref === "main" ? " selected" : ""}>main</option><option value="release"${pr.base.ref === "release" ? " selected" : ""}>release</option></select></label> <button name="branch-event" value="opened">Set target and send opened webhook</button> <button name="branch-event" value="edited">Retarget and send edited webhook</button></form><p><a href="/projects/1/setup">Project Setup</a> · <a href="/projects/1/runs">Project runs</a></p></section>` : ""}
        ${baseControls}
        ${supportsFork && pull === demoPull ? `<section><h2>Fork fixture</h2><p>Head repository: ${escape(pr.head.repo.full_name)}; author association: ${escape(pr.author_association)}.</p><form method="post" action="${pullPath}"><button name="fork" value="branch">Use branch PR</button><button name="fork" value="trusted">Use fork with trusted author</button><button name="fork" value="untrusted">Use fork with untrusted author</button></form></section>` : ""}
        ${supportsFork && existsSync("/app/dist/server/scan.js") && pull === demoPull ? `<section><h2>Fork scan fixture</h2><p>Push a new head with a selectable diff.</p><form method="post" action="${pullPath}"><button name="scan" value="clean">Push clean diff</button><button name="scan" value="suspicious">Push suspicious diff</button><button name="scan" value="malicious">Push malicious diff</button></form></section>` : ""}
        ${hasSizeControl ? `<form method="post" action="${pullPath}"><p>Choose the PR change for screen-size or flag-state media.</p><button name="fixture-flag" value="without">Use PR without flag changes</button> <button name="fixture-flag" value="with">Restore flag changes</button></form>` : ""}
        ${hasAccessControl ? `<form method="post" action="${pullPath}"><p>PR #42 initially leaves the provider client unchanged.</p><button name="push" value="provider">Change provider client</button></form>` : ""}
        ${prControls}
        ${testControls}
        ${hasIssueControl && issueLinked ? `<p>Closes <a href="${issuePath()}">#${issue.number} ${escape(issue.title)}</a>.</p>` : ""}
        ${supportsReferences ? `<section><h2>Reference images</h2><p>${imagesEnabled ? "The PR includes an expected design and a before image." : "Reference images are disabled."}</p><form method="post" action="${pullPath}"><button name="images" value="${imagesEnabled ? "disable" : "enable"}">${imagesEnabled ? "Disable" : "Enable"} reference images</button></form>${imagesEnabled ? `<p>Expected design:</p><img width="400" src="/fixture/reference/target.png" alt="Expected demo page"><p>Before (not a target):</p><img width="400" src="/fixture/reference/before.png" alt="Old unrelated setup screen">` : ""}</section>` : ""}
        ${issueControl}
        ${hasLinearControl ? `<section><h2>Linear fixture</h2><p>${linearNamed ? "PR description closes ENG-12." : "No Linear issue named in the PR."}</p><form method="post" action="${pullPath}"><button name="linear" value="${linearNamed ? "unname" : "name"}">${linearNamed ? "Remove ENG-12 from PR" : "Name ENG-12 in PR"}</button></form><p><a href="/fixture/linear">Manage Linear attachments and errors</a></p></section>` : ""}
        ${hasJiraControl ? `<section><h2>Jira fixture</h2><p>${jiraNamed ? "PR description closes FIX-42." : "No Jira issue named in the PR."}</p><form method="post" action="${pullPath}"><button name="jira" value="${jiraNamed ? "unname" : "name"}">${jiraNamed ? "Remove FIX-42 from PR" : "Name FIX-42 in PR"}</button></form></section>` : ""}
        ${hasCloudControl ? `<section><h2>Jira Cloud fixture</h2><p>${cloudNamed ? "PR description closes" : "PR description can close"} <a href="${cloudPath}/browse/${cloudIssue}">${cloudIssue}</a>.</p><form method="post" action="${pullPath}"><button name="jira-cloud" value="${cloudNamed ? "unname" : "name"}">${cloudNamed ? "Remove ${cloudIssue} from PR" : "Name ${cloudIssue} in PR"}</button></form></section>` : ""}
        <h2>Checks</h2>${upstreamRow || rows ? `<ul>${upstreamRow}${rows}</ul>` : "<p>No checks yet.</p>"}
        ${upstreamControl}
        ${previousRows ? `<details><summary>Checks for previous heads</summary><ul>${previousRows}</ul></details>` : ""}
        <h2>Comments</h2>${commentRows ? `<ul>${commentRows}</ul>` : ""}${commentForm}`);
    }
    if (repositories.some((repo) => pathname === `${prefix}/${repo.full_name}`)) {
      const repoPull = pulls.find(({ repo }) => pathname === `${prefix}/${repo}`);
      const pullLink = repoPull ? `<p><a href="${repoPull.pullPath}">Pull request #42</a></p>` : "";
      return html("Fixture repository", `<h1>${escape(pathname.slice(prefix.length + 1))}</h1>${pullLink}`);
    }
    if (pathname === `${prefix}/apps/${appSlug}` || pathname === `${prefix}/apps/${appSlug}/installations/new`) {
      return html("Fixture GitHub App", `<h1>${appSlug}</h1><p>The fixture app is installed for ${owner}.</p><a href="/">Open gespann</a>`);
    }
    return html("Local GitHub fixture", '<h1>Local GitHub fixture</h1><p>Only the seeded app, repositories, and PR #42 are available here.</p><a href="/">Open gespann</a>', 404);
  }

  class FixtureGithub extends Github {
    authorizeUrl(uri, state) {
      const url = new URL(super.authorizeUrl(uri, state));
      return `${prefix}${url.pathname}${url.search}`;
    }

    installUrl() {
      return `${prefix}${new URL(super.installUrl()).pathname}`;
    }
  }

  return {
    api, browser,
    github(settings) {
      appKey = createPublicKey(settings.privateKey);
      return new FixtureGithub(settings, api);
    },
  };
}
