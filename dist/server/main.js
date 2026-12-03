import { serve as listen } from "@hono/node-server";
import { createApp, githubApp, sealStoredGithubApp } from "./app.js";
import { loadConfig } from "./config.js";
import { AGENT_READY, Db } from "./db.js";
import { capFor, loadServerModule, priorityFor } from "./extension.js";
import { Github } from "./github.js";
import { createMailer } from "./mail.js";
import { startPrSync } from "./pulls.js";
import { startWeeklyReports } from "./report.js";
import { startMediaSweep } from "./retention.js";
/**
 * `gespann serve`: the web service, its webhook and the internal API. Jobs and Codex sign-ins run in
 * the orchestrator (docs/orchestrator.md).
 */
export async function serve() {
    const config = loadConfig();
    const db = new Db(config.dbPath);
    // Projects added before their owner connected an agent start their setup now.
    for (const { id } of db.sql.prepare(`select id from users where ${AGENT_READY}`).all())
        db.autoSetup(id);
    if (sealStoredGithubApp(config, db))
        console.log(JSON.stringify({ level: "info", message: "github app: its private key and secrets are now sealed with SESSION_SECRET" }));
    let cached = null;
    const github = () => {
        const app = githubApp(config, db);
        if (!app)
            throw new Error("This instance has no GitHub App yet. Create it at /setup.");
        if (!cached || cached.key !== app.appId)
            cached = { key: app.appId, gh: new Github(app) };
        return cached.gh;
    };
    const serverModule = await loadServerModule(config.serverModule);
    if (serverModule)
        console.log(JSON.stringify({ level: "info", message: `server module: ${serverModule.name}` }));
    const mailer = createMailer(config.mail);
    console.log(JSON.stringify({ level: "info", message: config.mail.smtpUrl ? `mail: over ${new URL(config.mail.smtpUrl).hostname} from ${config.mail.from}` : "mail: off (no SMTP_URL), mails only go to this log" }));
    const app = createApp({ config, db, github, githubReady: () => !!githubApp(config, db), module: serverModule, mailer });
    // Lite has no GitHub App: no PR closes, so there is nothing to sync and no media to sweep by PR.
    if (!config.lite)
        startPrSync({ db, github });
    // The orchestrator cannot ask the server module: caps and priorities go into the database (every 10 s, plans change rarely).
    const publish = () => db.publishJobCaps((owner) => capFor(serverModule, owner)?.jobs ?? null, (owner) => priorityFor(serverModule, owner));
    publish();
    setInterval(publish, 10_000).unref();
    startWeeklyReports({ db, baseUrl: config.baseUrl, mailer });
    if (!config.lite)
        startMediaSweep({ db, github, dataDir: config.dataDir, days: config.mediaRetentionDays, mergedDays: config.mediaRetentionMergedDays });
    listen({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
        console.log(JSON.stringify({ level: "info", message: `gespann listening on ${info.port}`, baseUrl: config.baseUrl }));
    });
}
