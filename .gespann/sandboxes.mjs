import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { prelude, ShellSandboxes, spawnCollect } from "/app/dist/server/sandbox.js";
import { coreUrl, demoUrl, fixtureCheckoutCommand, gitEnv } from "./fixture-git.mjs";
import { clearRetry } from "./fixture-retry.mjs";
import { failBaseReadFile, readOptional } from "./restart-state.mjs";

const sandboxRoot = "/data/sandboxes";

// The production worker still executes its usual commands, including real Git and the
// prepare/finish CLI from the core checkout. This provider runs them in private directories of the
// network-isolated fixture container, whose filesystem is discarded on teardown.
export class FixtureSandboxes extends ShellSandboxes {
  constructor(kind) {
    super();
    this.kind = kind;
    mkdirSync(sandboxRoot, { recursive: true });
  }

  async create() {
    const id = mkdtempSync(join(sandboxRoot, "box-"));
    const gespann = join(id, "gespann");
    const bin = join(id, ".npm-global", "bin");
    mkdirSync(gespann, { recursive: true });
    mkdirSync(bin, { recursive: true });
    execFileSync("git", ["clone", "--quiet", coreUrl, join(gespann, "core")], { env: gitEnv });
    if (!process.env.CODEX_AUTH_JSON) symlinkSync("/acceptance/fixture-codex.mjs", join(bin, "codex"));
    for (const agent of ["claude", "copilot", "grok"]) {
      if (agent !== "copilot" || !process.env.COPILOT_GITHUB_TOKEN) symlinkSync("/acceptance/fixture-claude.mjs", join(bin, agent));
    }
    return { id };
  }

  home(id) { return id; }
  async exists(id) { return existsSync(id); }
  async ensureRunning(id) {
    if (!await this.exists(id)) throw new Error("Missing fixture sandbox");
  }
  async keepAlive() {}
  async stop(id) {
    if (process.env.ACCEPTANCE_SECOND_TRY === "1") clearRetry(join(id, "gespann"));
  }
  async remove(id) { rmSync(id, { recursive: true, force: true }); }

  async exec(id, command, timeoutSeconds) {
    const result = await super.exec(id, command, timeoutSeconds);
    if (process.env.ACCEPTANCE_BASE_TIP !== "1" || result.exitCode !== 0 || !readOptional(failBaseReadFile)) return result;
    // This fetch shape belongs to PR runs. The origin check excludes extra-demo, which shares the bare remote.
    const fetch = command.match(/ -C '(\/[\w./-]+)' fetch --quiet origin '\+refs\/heads\/main:refs\/remotes\/origin\/main' '\+refs\/pull\/42\/head:refs\/remotes\/origin\/pr\/42' 2>&1$/);
    if (!fetch) return result;
    const [, repo] = fetch;
    const origin = await super.exec(id, `git -C ${repo} config --get remote.origin.url`, 30);
    if (origin.exitCode !== 0 || origin.stdout.trim() !== demoUrl || !readOptional(failBaseReadFile)) return result;
    rmSync(failBaseReadFile);
    // The fetch already succeeded. Remove only this sandbox's ref so the worker's own rev-parse fails.
    const deleted = await super.exec(id, `git -C ${repo} update-ref -d refs/remotes/origin/main`, 30);
    if (deleted.exitCode !== 0) throw new Error(`Fixture could not remove fetched origin/main: ${deleted.stderr}`);
    console.log("Fixture PR #42: fetch succeeded and the sandbox's origin/main was removed.");
    return result;
  }

  async shell(id, script, options) {
    return spawnCollect("bash", ["-c", `${prelude(this.home(id))}\n${fixtureCheckoutCommand(script)}`], {
      ...options,
      env: {
        ...gitEnv,
        GESPANN_FIXTURE_GIT_CONFIG: gitEnv.GIT_CONFIG_GLOBAL,
        ACCEPTANCE_SANDBOX_KIND: this.kind,
        NPM_CONFIG_CACHE: "/opt/fixture/npm-cache",
        NPM_CONFIG_OFFLINE: "true",
      },
    });
  }
}

export default function createFixtureSandboxes() {
  return new FixtureSandboxes("fixture-module");
}
