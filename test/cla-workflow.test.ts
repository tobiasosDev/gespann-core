import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const run = promisify(execFile);
type Step = { run?: string; uses?: string; with?: Record<string, string> };
const workflow = parse(readFileSync(new URL("../.github/workflows/cla.yml", import.meta.url), "utf8"));
const signingSteps: Step[] = workflow.jobs.cla.steps;
const signerIndex = signingSteps.findIndex(step => step.uses?.startsWith("contributor-assistant/github-action@"));
const signer = signingSteps[signerIndex];
const bundle = process.env.CLA_SIGNER_BUNDLE;
const bundleRequired = "Set CLA_SIGNER_BUNDLE to the pinned action's dist/index.js (see CONTRIBUTING.md)";
const skip = !bundle && !process.env.CI ? bundleRequired : false;
const repo = "maintainer/project";
const repository = { id: 100 };
const contributor = { id: 42, login: "contributor", type: "User" };
const bot = { id: 41898282, login: "github-actions[bot]", type: "Bot" };
const head = "a".repeat(40);
const pr = { number: 7, head: { sha: head, ref: "feature", repo: { id: 200 } }, base: { repo: repository } };
const signature = {
  id: contributor.id, name: contributor.login, comment_id: 27, pullRequestNo: pr.number,
  created_at: "2026-01-01T00:00:00Z", repoId: repository.id,
};
const signingComment = {
  id: signature.comment_id, user: contributor, created_at: signature.created_at,
  body: "I have read the gespann CLA and I hereby sign it.",
};

for (const { reminderFirst, commits } of [
  { reminderFirst: true, commits: 1 },
  { reminderFirst: false, commits: 1 },
  { reminderFirst: true, commits: 101 },
]) {
  const order = reminderFirst ? "reminder first" : "signature first";
  test(`CLA records the first signature (${order}, ${commits} commits)`, { skip }, async t => {
    assert.ok(bundle, bundleRequired);
    const actionCode = await readFile(bundle);
    assert.ok(signer, "CLA Assistant step is missing");
    assert.equal(signer.uses?.split("@")[1], "ca4a40a7d1004f18d9960b404b97e5f30a505a08");
    assert.equal(createHash("sha256").update(actionCode).digest("hex"),
      "a44111084c0d4782206c04b4276292f7fec6d1f7a33525512fbeef3242079dfb");
    const dir = await mkdtemp(join(tmpdir(), "cla-workflow-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const action = join(dir, "signer.cjs");
    await writeFile(action, actionCode);
    const gh = fileURLToPath(new URL("./fixtures/cla-gh.mjs", import.meta.url));
    await writeFile(join(dir, "gh"), `#!/bin/bash\nexec "$CLA_NODE" "$CLA_GH" "$@"\n`, { mode: 0o700 });

    const comments: (typeof signingComment)[] = [];
    let ledger = { signedContributors: [] as unknown[] };
    let writes = 0;
    const statuses: unknown[] = [];
    const file = `/repos/${repo}/contents/signatures/v1/cla.json`;
    const issueComments = `/repos/${repo}/issues/7/comments`;
    const pulls = `/repos/${repo}/pulls`;
    const author = { user: { login: contributor.login, databaseId: contributor.id } };
    const edge = { node: { commit: { author } } };

    const respond = async (req: IncomingMessage, res: ServerResponse) => {
      const path = decodeURIComponent(new URL(req.url!, "http://localhost").pathname);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? JSON.parse(raw) : undefined;
      let result;
      switch (`${req.method} ${path}`) {
        case `GET ${pulls}`: result = [pr]; break;
        case `GET ${pulls}/7`: result = { ...pr, commits }; break;
        case `GET ${pulls}/7/commits`: result = [{ author: contributor }]; break;
        case `GET /repos/${repo}/branches/cla-signatures`: result = {}; break;
        case `GET ${file}`:
          result = { sha: "ledger-sha", content: Buffer.from(JSON.stringify(ledger)).toString("base64") };
          break;
        case `PUT ${file}`:
          if (body.branch !== "cla-signatures" || body.sha !== "ledger-sha") {
            res.writeHead(409).end("Wrong ledger branch or SHA");
            return;
          }
          ledger = JSON.parse(Buffer.from(body.content, "base64").toString());
          writes++;
          result = {};
          break;
        case `GET ${issueComments}`: result = comments.slice(0, 30); break;
        case `POST ${issueComments}`:
          comments.push({ ...signingComment, id: 28, body: body.body, user: bot });
          result = {};
          break;
        case `PATCH /repos/${repo}/issues/comments/28`:
          comments.find(comment => comment.id === 28)!.body = body.body;
          result = {};
          break;
        case "POST /graphql":
          // The pinned signer reads the first page, omitting the unsigned 101st author.
          result = { data: { repository: { pullRequest: { commits: {
            totalCount: commits, edges: Array.from({ length: Math.min(commits, 100) }, () => edge),
            pageInfo: { hasNextPage: commits > 100 },
          } } } } };
          break;
        case `GET /repos/${repo}/actions/workflows`:
          result = { total_count: 1, workflows: [{ id: 1, name: workflow.name }] };
          break;
        case `GET /repos/${repo}/actions/workflows/1/runs`:
          result = { total_count: 0, workflow_runs: [] };
          break;
        case `POST /repos/${repo}/statuses/${head}`:
          statuses.push(body);
          result = {};
          break;
        default:
          res.writeHead(404).end(`Unexpected API call: ${req.method} ${req.url}`);
          return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    };
    const requestErrors: unknown[] = [];
    const server = createServer((req, res) => {
      void respond(req, res).catch((error: unknown) => {
        requestErrors.push(error);
        res.writeHead(500).end("CLA fixture request failed");
      });
    });
    t.after(() => assert.deepEqual(requestErrors, []));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const eventPath = join(dir, "event.json");
    const outputPath = join(dir, "github-output");
    const env = {
      PATH: `${dir}:${process.env.PATH}`, CLA_NODE: process.execPath, CLA_GH: gh,
      GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
      GITHUB_TOKEN: "test-token", GITHUB_REPOSITORY: repo, REPO: repo, REPO_ID: String(repository.id),
      GITHUB_WORKFLOW: workflow.name, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath,
      GITHUB_SERVER_URL: "https://github.example", GITHUB_RUN_ID: "1",
      FILE: "signatures/v1/cla.json",
    };
    const shell = (step: Step, extra: Record<string, string>) => run("bash", ["-c", step.run!], {
      env: { ...env, ...extra },
    });
    const remind = async () => {
      await writeFile(eventPath, JSON.stringify({
        repository, workflow_run: {
          event: "pull_request", head_repository: { id: pr.head.repo.id, owner: contributor },
          head_branch: pr.head.ref, head_sha: head,
        },
      }));
      await shell(workflow.jobs.remind.steps[0], { GITHUB_EVENT_NAME: "workflow_run" });
    };

    if (reminderFirst) await remind();
    comments.push(signingComment);
    await writeFile(eventPath, JSON.stringify({
      action: "created", repository, issue: { number: pr.number, pull_request: {} }, comment: signingComment,
    }));
    const signingEnv = { GITHUB_EVENT_NAME: "issue_comment", GITHUB_ACTOR: contributor.login };
    for (const step of signingSteps.slice(0, signerIndex)) await shell(step, signingEnv);
    const inputs = Object.fromEntries(Object.entries({
      "use-dco-flag": "false", "suggest-recheck": "true", ...signer.with,
    }).map(([key, value]) => [`INPUT_${key.toUpperCase()}`, value]));
    const outcome = await run(process.execPath, [action], { env: { ...env, ...signingEnv, ...inputs } })
      .then(() => undefined, (error: Error & { stdout: string }) => error);

    assert.deepEqual(ledger.signedContributors, [signature], outcome?.stdout);
    assert.equal(writes, 1);
    assert.ifError(outcome);
    const headOutput = (await readFile(outputPath, "utf8")).trim().split("=").at(-1)!;
    for (const step of signingSteps.slice(signerIndex + 1)) {
      await shell(step, { ...signingEnv, PR: String(pr.number), HEAD_SHA: headOutput });
    }
    assert.deepEqual(statuses, commits > 100 ? [] : [{
      state: "success", context: "cla", description: "All contributors have signed the CLA",
      target_url: `https://github.example/${repo}/actions/runs/1`,
    }]);

    if (!reminderFirst) await remind();
    assert.equal(comments.filter(comment => comment.user === bot).length, 1);
  });
}
