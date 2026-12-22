import { writeSync } from "node:fs";
import { validateStoredSecrets } from "./rotate-secrets.ts";
import { warnAtStart } from "./worker-protocol.ts";
import { serve as listen } from "@hono/node-server";
import { createApp, drainWebhooks, githubApp, sealStoredGithubApp, startCiRecovery } from "./app.ts";
import { loadConfig } from "./config.ts";
import { AGENT_READY, Db } from "./db.ts";
import { publishBlocks } from "../verify/blocks.ts";
import { hostKits } from "../verify/kits.ts";
import { capFor, loadServerModule, priorityFor } from "./extension.ts";
import { watchBeats } from "./internal.ts";
import { Github } from "./github.ts";
import { drainRunNotices, drainRunPublications } from "./jobs.ts";
import { createMailer } from "./mail.ts";
import { startGateReconciliation } from "./gate.ts";
import { startPrSync } from "./pulls.ts";
import { startWeeklyReports } from "./report.ts";
import { startMediaSweep } from "./retention.ts";

/**
 * `gespann serve`: the web service, its webhook and the internal API. Jobs and Codex sign-ins run in
 * the orchestrator (docs/orchestrator.md).
 */
export async function serve(): Promise<void> {
  const config = loadConfig();
  const db = new Db(config.dbPath);
  validateStoredSecrets(config, db);
  // Projects added before their owner connected an agent start their setup now.
  for (const { id } of db.sql.prepare(`select id from users where ${AGENT_READY}`).all() as { id: number }[]) db.autoSetup(id);
  if (sealStoredGithubApp(config, db)) console.log(JSON.stringify({ level: "info", message: "github app: its private key and secrets are now sealed with SESSION_SECRET" }));
  let cached: { key: string; gh: Github } | null = null;
  const github = () => {
    const app = githubApp(config, db);
    if (!app) throw new Error("This instance has no GitHub App yet. Create it at /setup.");
    if (!cached || cached.key !== app.appId) cached = { key: app.appId, gh: new Github(app) };
    return cached.gh;
  };
  const serverModule = await loadServerModule(config.serverModule);
  if (serverModule) console.log(JSON.stringify({ level: "info", message: `server module: ${serverModule.name}` }));
  // The orchestrator shares this directory and puts the blocks into each sandbox.
  publishBlocks(config.dataDir, hostKits());
  const mailer = createMailer(config.mail);
  console.log(JSON.stringify({ level: "info", message: config.mail.smtpUrl ? `mail: over ${new URL(config.mail.smtpUrl).hostname} from ${config.mail.from}` : "mail: off (no SMTP_URL), mails only go to this log" }));
  const deps = { config, db, github, githubReady: () => !!githubApp(config, db), module: serverModule, mailer };
  const app = createApp(deps);
  // Lite has no GitHub App: no PR closes, so there is nothing to sync and no media to sweep by PR.
  db.recoverRunQueue();
  // An older worker still lets each pull request's recipe decide its keys: the log says so at every start.
  warnAtStart(db);
  if (!config.lite) {
    startPrSync({ db, github });
    startCiRecovery(deps);
    const retry = () => void drainRunPublications({ db, github, config }).catch((err: Error) => console.error(JSON.stringify({ level: "error", at: "publish runs", message: err.message })));
    retry();
    setInterval(retry, 5000).unref();
    const replay = () => void drainWebhooks(deps).catch((err: Error) => console.error(JSON.stringify({ level: "error", at: "replay webhooks", message: err.message })));
    replay();
    setInterval(replay, 5000).unref();
  }
  // Runs that ended go to the project webhook and the server module (jobs.ts drainRunNotices), in lite too.
  const announce = () => {
    drainRunNotices({ db, config, module: serverModule }).catch((err: unknown) => {
      console.error(JSON.stringify({ level: "error", at: "announce runs", message: (err as Error).message }));
    });
  };
  announce();
  setInterval(announce, 5000).unref();
  // Dates each orchestrator heartbeat by this server's clock, for what Settings promises (internal.ts).
  watchBeats(db);
  // The orchestrator cannot ask the server module: caps and priorities go into the database (every 10 s, plans change rarely).
  const publish = () => db.publishJobCaps((owner) => capFor(serverModule, owner)?.jobs ?? null, (owner) => priorityFor(serverModule, owner));
  publish();
  setInterval(publish, 10_000).unref();
  startWeeklyReports({ db, baseUrl: config.baseUrl, mailer });
  if (!config.lite) startGateReconciliation({ db, github, baseUrl: config.baseUrl }, () => !!githubApp(config, db));
  if (!config.lite) startMediaSweep({ db, github, dataDir: config.dataDir, days: config.mediaRetentionDays, mergedDays: config.mediaRetentionMergedDays });
  const server = listen({ fetch: app.fetch, port: config.port, hostname: config.bindHost }, (info) => {
    console.log(JSON.stringify({ level: "info", message: `gespann listening on ${info.port}`, baseUrl: config.baseUrl }));

  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    const deadline = setTimeout(() => {
      try {
        writeSync(2, JSON.stringify({ level: "warn", message: "Shutdown timed out waiting for the database timing worker after 3 seconds" }) + "\n");
      } finally {
        // Db.close() has requested worker termination. Node's exit would still join
        // the worker, so replace the process and exit with the same PID, even as PID 1.
        try {
          process.execve?.(process.execPath, [process.execPath, "-e", "process.exit(1)"], {});
        } finally {
          // Abort if process replacement is unavailable or fails.
          process.abort();
        }
      }
    }, 3_000);
    void db.close().then(() => {
      clearTimeout(deadline);
      process.exit(0);
    }, (err: Error) => {
      clearTimeout(deadline);
      console.error(JSON.stringify({ level: "error", at: "shutdown", message: err.message }));
      process.exit(1);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
