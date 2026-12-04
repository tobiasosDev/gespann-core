import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { listen, waitMs } from "./child.mjs";

export const a = "a".repeat(40);
export const b = "b".repeat(40);
export const c = "c".repeat(40);
export const webhookSecret = "local-test-webhook-secret";
export const repo = { full_name: "example/shop", id: 42, private: false };
const prefix = `/repos/${repo.full_name}`;

/**
 * `policyDown()`: while true, GitHub does not answer the committed recipe, so the server cannot read the key policy.
 * `headRecipe`: the recipe committed at the PR head; without it the head has none.
 */
export async function github(t, { fork = false, failPublication = false, accessRecipe, headRecipe, beforeCreate, beforeRetry, pullUnavailable, ciRead, count = 1, policyDown } = {}) {
  const checks = new Map();
  const history = [];
  const comments = [];
  const writes = [];
  const pr = {
    number: 7, node_id: "PR_7", title: "Show the cart total", body: "Open the cart.", draft: false,
    state: "open", author_association: fork ? "NONE" : "MEMBER", labels: [],
    head: { sha: a, ref: "cart", repo: fork ? { full_name: "outsider/shop", id: 43 } : repo },
    base: { sha: b, ref: "main", repo }, html_url: "https://github.com/example/shop/pull/7",
  };
  const pulls = Array.from({ length: count }, (_, i) => {
    if (i === 0) return pr;
    const number = pr.number + i;
    return {
      ...pr, number, node_id: `PR_${number}`, html_url: `https://github.com/example/shop/pull/${number}`,
      head: { ...pr.head, ref: `branch-${number}`, sha: number.toString(16).padStart(40, "0") },
    };
  });
  const pullsByNumber = new Map(pulls.map(pull => [pull.number, pull]));
  const commentsByPr = new Map(pulls.map(pull => [pull.number, []]));
  let terminalAttempts = 0;
  let policyReads = 0;
  const url = await listen(t, async (method, { pathname: path, searchParams }, body, headers) => {
    const json = (body, status) => ({ body, status });
    if (method === "POST" && path === "/app/installations/9/access_tokens") {
      assert.match(headers.authorization, /^Bearer .+\..+\..+$/);
      if (body?.repository_ids) {
        assert.deepEqual(body, { repository_ids: [repo.id], permissions: { contents: "read" } });
        return json({ token: "fixture-checkout-token", repositories: [{ id: repo.id }], permissions: { contents: "read" } }, 201);
      }
      return json({ token: "fixture-installation-token", expires_at: "2099-01-01T00:00:00Z" }, 201);
    }
    if (method === "DELETE" && path === "/installation/token") {
      assert.equal(headers.authorization, "Bearer fixture-checkout-token");
      return { status: 204 };
    }
    assert.equal(headers.authorization, "Bearer fixture-installation-token");
    if (method === "GET" && path === `${prefix}/activity`) return json([]);
    const pullRoute = path.slice(prefix.length).match(/^\/pulls\/(\d+)(\/files)?$/);
    if (method === "GET" && path.startsWith(prefix) && pullRoute) {
      const pull = pullsByNumber.get(Number(pullRoute[1]));
      assert.ok(pull, `unknown PR ${pullRoute[1]}`);
      if (pullRoute[2]) return json([{ filename: "cart.html" }]);
      return pullUnavailable?.() ? json({ message: "read temporarily unavailable" }, 503) : json(pull);
    }
    if (method === "GET" && path.startsWith(`${prefix}/compare/`)) {
      return json({ files: [{ filename: "cart.html", status: "modified", patch: "+Cart total" }] });
    }
    if (method === "POST" && path === "/graphql" && body.query.includes("closingIssuesReferences")) {
      return json({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } } });
    }
    if (method === "GET" && path === `/repositories/${repo.id}/contents/.gespann/verify.yml`) {
      policyReads++;
      const failure = await policyDown?.();
      if (failure) return json({ message: "fixture outage" }, typeof failure === "number" ? failure : 503);
      // Without `headRecipe` the PR head has no committed recipe: the default branch's (no ref) is the policy.
      const committed = searchParams.has("ref") ? headRecipe : accessRecipe;
      return committed ? json({ type: "file", encoding: "base64", content: Buffer.from(committed).toString("base64") }) : json({ message: "Not Found" }, 404);
    }
    if (method === "GET" && path === `/repositories/${repo.id}/git/ref/heads/main`) return json({ object: { sha: b } });
    if (method === "GET" && path.startsWith(`/repositories/${repo.id}/compare/${b}...`)) return json({ files: [{ filename: "cart.html" }] });
    if (method === "GET" && path === `/repositories/${repo.id}`) return json(repo);
    if (method === "GET" && (path.endsWith("/status") || path.endsWith("/check-runs") && !searchParams.has("check_name"))) {
      const limited = ciRead?.(path);
      if (limited) return limited;
    }
    if (method === "GET" && path.endsWith("/status")) return json({ statuses: [{ context: "fixture/ci", state: "success" }] });
    if (method === "GET" && path.endsWith("/statuses")) return json([{ context: "fixture/ci", state: "success" }]);
    if (method === "GET" && path.endsWith("/check-runs")) {
      const existing = searchParams.get("check_name") === "gespann/verify"
        ? [...checks].filter(([, check]) => path.includes(`/${check.head_sha}/`)).map(([id, check]) => ({ ...check, id, app: { slug: "fixture" } }))
        : [];
      return json({ check_runs: existing });
    }
    if (method === "POST" && path === `${prefix}/check-runs`) {
      if (beforeCreate) await beforeCreate();
      const id = checks.size + 1;
      assert.equal(body.name, "gespann/verify");
      checks.set(id, body);
      history.push({ head: body.head_sha, status: body.status });
      return json({ id }, 201);
    }
    if (method === "PATCH" && path.startsWith(`${prefix}/check-runs/`)) {
      const id = Number(path.split("/").at(-1));
      const previous = checks.get(id);
      assert.ok(previous, `check ${id} was created`);
      if (failPublication && body.status === "completed") {
        if (++terminalAttempts === 1) return json({ message: "temporary fixture failure" }, 503);
        beforeRetry();
      }
      checks.set(id, { ...previous, ...body });
      history.push({ head: previous.head_sha, status: body.status, ...(body.conclusion && { conclusion: body.conclusion }) });
      return json({ id });
    }
    const commentsRoute = path.slice(prefix.length).match(/^\/issues\/(\d+)\/comments$/);
    if (path.startsWith(prefix) && commentsRoute) {
      const ids = commentsByPr.get(Number(commentsRoute[1]));
      assert.ok(ids);
      if (method === "GET") return json(ids.map(id => ({ id, body: comments[id - 1], user: { login: "fixture[bot]" } })));
      if (method === "POST") {
        writes.push(method);
        const id = comments.push(body.body);
        ids.push(id);
        return json({ id }, 201);
      }
    }
    if (method === "PATCH" && path.startsWith(`${prefix}/issues/comments/`)) {
      const id = Number(path.split("/").at(-1));
      assert.ok(comments[id - 1]);
      writes.push(method);
      comments[id - 1] = body.body;
      return json({ id });
    }
    assert.fail(`Unexpected GitHub request ${method} ${path}`);
  });
  return {
    url, checks, history, comments, writes, pr, pulls, commentsByPr,
    get terminalAttempts() { return terminalAttempts; },
    get policyReads() { return policyReads; },
    async send(origin, action = "opened", deliver = {}) {
      const pull = deliver.pull ?? pr;
      const body = JSON.stringify({
        action, number: pull.number, pull_request: pull, repository: repo,
        installation: { id: 9 }, sender: { login: "contributor", type: "User" }, ...deliver.payload,
      });
      const sig = createHmac("sha256", webhookSecret).update(body).digest("hex");
      const response = await fetch(`${origin}/github/webhook`, {
        method: "POST", body, signal: AbortSignal.timeout(waitMs),
        headers: {
          "content-type": "application/json", "x-github-event": deliver.event ?? "pull_request",
          "x-github-delivery": randomUUID(), "x-hub-signature-256": `sha256=${sig}`,
        },
      });
      assert.equal(response.status, 202, await response.text());
    },
  };
}
