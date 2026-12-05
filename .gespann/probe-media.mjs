import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Db } from "/app/dist/server/db.js";
import { sweepMedia } from "/app/dist/server/retention.js";
import { mediaFixture } from "./fixture-media.mjs";
import { createGithubFixture, githubAppSettings, repoAccess } from "./github-fixture.mjs";

const origin = "http://127.0.0.1:3000";
const commits = { head: "b".repeat(40), base: "a".repeat(40), quoteHeads: {}, scenarioHeads: {} };
const dir = mkdtempSync(join(tmpdir(), "fixture-media-"));
try {
  const db = new Db(":memory:");
  const owner = db.upsertUser({ github_id: 1001, login: "fixture", name: null, avatar: null });
  const repo = repoAccess[0];
  const project = db.createProject({ owner_id: owner.id, installation_id: 501, repo: repo.full_name, repo_id: repo.repo_id, default_branch: "main" });
  const fixture = createGithubFixture(origin, commits, join(dir, "github.json"), {});
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const github = () => fixture.github({ ...githubAppSettings, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }) });
  const media = mediaFixture(db, dir, db.project(project), commits, fileURLToPath(new URL("./reference-target.png", import.meta.url)));
  /** @type {any} */
  let closure;
  const post = async (number, action) => {
    const result = await fixture.browser(new Request(`${origin}/fixture/github/${repo.full_name}/pull/${number}`, {
      method: "POST", headers: { origin }, body: new URLSearchParams({ action }),
    }), {
      mediaFixture: { ...media, sweep: () => sweepMedia({ db, github, dataDir: dir, days: 14, mergedDays: 90 }) },
      deliver: async (request) => {
        assert.equal(request.headers.get("x-github-event"), "pull_request");
        closure = await request.json();
        return new Response(null, { status: 202 });
      },
    });
    assert.equal(result.status, 303);
  };
  await post(54, "seed");
  assert.equal(db.run_(media.describe(54).id).files, "[]");
  assert.deepEqual(media.describe(54).files, ["private-reference-1.png", "partial-proof.png"]);
  await post(54, "close");
  assert.equal(closure.repository.id, repo.repo_id);
  assert.deepEqual(media.describe(54).files, []);
  await post(55, "seed");
  await post(55, "close");
  assert.notEqual(closure.repository.id, repo.repo_id);
  assert.deepEqual(media.describe(55).files, ["partial-proof.png"]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
