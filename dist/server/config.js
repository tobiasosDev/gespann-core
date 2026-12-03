import { isAbsolute, join, resolve } from "node:path";
import { mailSettings } from "./mail.js";
export function loadConfig(env = process.env) {
    const production = env.NODE_ENV === "production";
    const lite = env.LITE === "1";
    const dataDir = env.DATA_DIR ?? (production ? "/data" : join(process.cwd(), ".data"));
    const port = Number(env.PORT ?? 3000);
    const baseUrl = (env.BASE_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
    const sessionSecret = env.SESSION_SECRET ?? (production ? "" : "dev-only-session-secret");
    // Lite serves only 127.0.0.1 (the launcher binds the port there), so plain http is fine for it.
    if (production && ((!lite && !baseUrl.startsWith("https://")) || sessionSecret.length < 32)) {
        throw new Error("production needs an https BASE_URL and a SESSION_SECRET of at least 32 characters");
    }
    const liteRoot = (env.LITE_ROOT ?? "/").trim() || "/";
    if (lite && !isAbsolute(liteRoot))
        throw new Error(`LITE_ROOT ${liteRoot} is not an absolute path`);
    const github = {};
    if (env.GITHUB_APP_ID)
        github.appId = env.GITHUB_APP_ID;
    if (env.GITHUB_APP_SLUG)
        github.slug = env.GITHUB_APP_SLUG;
    if (env.GITHUB_APP_PRIVATE_KEY)
        github.privateKey = env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n");
    if (env.GITHUB_WEBHOOK_SECRET)
        github.webhookSecret = env.GITHUB_WEBHOOK_SECRET;
    if (env.GITHUB_CLIENT_ID)
        github.clientId = env.GITHUB_CLIENT_ID;
    if (env.GITHUB_CLIENT_SECRET)
        github.clientSecret = env.GITHUB_CLIENT_SECRET;
    const allowedUsers = (env.ALLOWED_USERS ?? "").split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);
    if (env.ALLOWED_USERS !== undefined && !allowedUsers.length)
        throw new Error("ALLOWED_USERS is set but names no GitHub login; remove it to let everyone sign in");
    return {
        baseUrl,
        port,
        dataDir,
        dbPath: env.DATABASE_PATH ?? join(dataDir, "gespann.sqlite"),
        sessionSecret,
        serverModule: (env.SERVER_MODULE ?? "").trim(),
        mediaRetentionDays: days(env, "MEDIA_RETENTION_DAYS", "10"),
        mediaRetentionMergedDays: days(env, "MEDIA_RETENTION_MERGED_DAYS", "90"),
        adminToken: env.ADMIN_TOKEN ?? "",
        allowedUsers,
        production,
        jiraAllowPrivate: /^(1|true|yes)$/i.test((env.JIRA_ALLOW_PRIVATE ?? "").trim()),
        mail: mailSettings(env),
        lite,
        liteRoot: resolve(liteRoot),
        // Lite only, as in the orchestrator: a hosted instance keeps every run on its owner's sign-in.
        codexEndpoint: lite && !!env.CODEX_BASE_URL?.trim(),
        github,
    };
}
/** A whole number of days, or null for `off`. */
function days(env, name, fallback) {
    const value = (env[name] ?? fallback).trim().toLowerCase();
    if (value === "off")
        return null;
    if (!/^\d{1,4}$/.test(value))
        throw new Error(`${name} ${value} is not a whole number of days or off`);
    return Number(value);
}
