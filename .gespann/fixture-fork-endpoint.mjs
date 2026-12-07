import { randomUUID } from "node:crypto";

export function forkEndpointAvailable(env) {
  return env.ACCEPTANCE_FORK_ENDPOINT === "1" && env.ACCEPTANCE_REMOTE_KIND === "fixture-http" &&
    env.SANDBOX_PROVIDER === "remote" && env.WORKER === "external" &&
    !env.CODEX_AUTH_JSON && !env.LINEAR_API_KEY && !env.JIRA_API_TOKEN &&
    !env.COPILOT_GITHUB_TOKEN && !env.GITHUB_COMPARE_TOKEN;
}

// Only the Rust worker loads the synthetic endpoint. The UI stays in GitHub mode
// and queues the real fork run into their shared database.
export function forkEndpointEnv(env) {
  if (!forkEndpointAvailable(env)) throw new Error("Fixture fork endpoint needs the offline HTTP sandbox profile");
  return {
    LITE: "1",
    CODEX_BASE_URL: `http://127.0.0.1:${env.PORT ?? 3000}/fixture/codex-endpoint/v1`,
    CODEX_API_KEY: `GESPANN_FIXTURE_${randomUUID()}`,
  };
}
