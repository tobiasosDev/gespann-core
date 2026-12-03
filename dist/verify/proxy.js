import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
/** Ready-made settings for providers whose SDKs read a base-address variable. */
export const PRESETS = {
    anthropic: { upstream: "https://api.anthropic.com", url: "ANTHROPIC_BASE_URL", auth: "x-api-key" },
    openai: { upstream: "https://api.openai.com/v1", url: "OPENAI_BASE_URL", auth: "bearer" },
    openrouter: { upstream: "https://openrouter.ai/api/v1", url: "OPENROUTER_BASE_URL", auth: "bearer" },
    mistral: { upstream: "https://api.mistral.ai", url: "MISTRAL_BASE_URL", auth: "bearer" },
};
/** The placeholder the app gets instead of the key, so its SDK starts; the proxy replaces it. */
export const PLACEHOLDER = "gespann-proxy-holds-the-key";
/** Headers that carry a credential: never forwarded from the app, never recorded. */
const CREDENTIALS = ["authorization", "x-api-key", "api-key", "x-goog-api-key", "proxy-authorization", "cookie"];
/** Response headers that describe the transfer, not the answer. */
const TRANSFER = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "date"]);
/** A JSON value with object keys sorted and the `ignore` paths removed, so equal calls hash equal. */
function canonical(value, ignore, at = "") {
    if (Array.isArray(value))
        return value.map((v) => canonical(v, ignore, at));
    if (value && typeof value === "object") {
        const out = {};
        for (const k of Object.keys(value).sort()) {
            const path = at ? `${at}.${k}` : k;
            if (ignore.includes(path))
                continue;
            out[k] = canonical(value[k], ignore, path);
        }
        return out;
    }
    return value;
}
/** The recording key of a call: method, path with query, and the body (JSON canonical, else its bytes). */
export function callKey(method, path, body, ignore = []) {
    let shown;
    try {
        shown = JSON.stringify(canonical(JSON.parse(body.toString("utf8")), ignore));
    }
    catch {
        shown = createHash("sha256").update(body).digest("hex");
    }
    return createHash("sha256").update(`${method.toUpperCase()} ${path}\n${shown}`).digest("hex");
}
const fileOf = (dir, key) => join(dir, `${key.slice(0, 32)}.json`);
function readRecording(dirs, key) {
    for (const dir of dirs) {
        const f = fileOf(dir, key);
        if (!existsSync(f))
            continue;
        try {
            const r = JSON.parse(readFileSync(f, "utf8"));
            if (Array.isArray(r.responses) && r.responses.length)
                return r;
        }
        catch {
            // a broken file counts as none
        }
    }
    return undefined;
}
/** `text` with every occurrence of the key replaced, before anything reaches a file. */
const redact = (text, key) => (key.length >= 8 ? text.split(key).join("[key]") : text);
function bodyOf(buf) {
    const text = buf.toString("utf8");
    return Buffer.from(text, "utf8").equals(buf) ? { text } : { base64: buf.toString("base64") };
}
async function readBody(req) {
    const chunks = [];
    for await (const c of req)
        chunks.push(c);
    return Buffer.concat(chunks);
}
function send(res, r) {
    const body = r.base64 !== undefined ? Buffer.from(r.base64, "base64") : Buffer.from(r.text ?? "", "utf8");
    res.writeHead(r.status, { ...r.headers, "content-length": String(body.length) });
    res.end(body);
}
/** 400: no SDK retries it, so a miss stays one miss instead of a retry storm. */
function refuse(res, type, message) {
    send(res, { status: 400, headers: { "content-type": "application/json" }, text: JSON.stringify({ type: "error", error: { type, message } }) });
}
/** Starts the proxy on 127.0.0.1; `secret` is the provider key, empty when none is stored. */
export async function startProxy(cfg, secret) {
    const upstream = new URL(cfg.upstream);
    const prefix = upstream.pathname.replace(/\/+$/, "");
    const stats = { replayed: 0, live: 0, missed: 0, overBudget: 0 };
    const seen = new Map();
    const saveStats = () => {
        if (cfg.stats)
            writeFileSync(cfg.stats, `${JSON.stringify(stats)}\n`);
    };
    saveStats();
    for (const d of [cfg.write, cfg.misses])
        if (d)
            mkdirSync(d, { recursive: true });
    const handle = async (req, res) => {
        const method = req.method ?? "GET";
        const path = req.url ?? "/";
        if (path === "/__gespann/health")
            return send(res, { status: 200, headers: { "content-type": "application/json" }, text: JSON.stringify({ ok: true, stats }) });
        const body = await readBody(req);
        const id = callKey(method, path, body, cfg.ignore);
        const nth = seen.get(id) ?? 0;
        seen.set(id, nth + 1);
        const label = `${method} ${path.split("?")[0]}`;
        const recorded = cfg.live === "all" ? undefined : readRecording(cfg.read, id);
        if (recorded) {
            stats.replayed++;
            saveStats();
            // The n-th identical call gets the n-th recorded answer, or the last one (a retry after it).
            return send(res, recorded.responses[Math.min(nth, recorded.responses.length - 1)]);
        }
        const sent = redact(body.toString("utf8"), secret);
        const miss = (type, why) => {
            stats.missed++;
            if (type === "gespann_budget")
                stats.overBudget++;
            saveStats();
            if (cfg.misses)
                writeFileSync(join(cfg.misses, `${id.slice(0, 16)}-${nth}.json`), `${JSON.stringify({ method, path, body: sent, why }, null, 1)}\n`);
            refuse(res, type, `gespann has no recorded answer for ${label} (${cfg.name}, call ${id.slice(0, 12)}): ${why}`);
        };
        // Only a path on the provider: an absolute or odd target could carry the key to another host.
        const target = path.startsWith("/") ? new URL(`${upstream.origin}${path.startsWith(prefix) ? path : `${prefix}${path}`}`) : undefined;
        if (target?.origin !== upstream.origin)
            return refuse(res, "gespann_proxy", `not a path on ${upstream.origin}: ${label}`);
        if (!secret)
            return miss("gespann_replay_miss", "no key is stored for it");
        if (cfg.live === "none")
            return miss("gespann_replay_miss", "this run does not reach the real provider");
        if (stats.live >= cfg.budget)
            return miss("gespann_budget", `the run's budget of ${cfg.budget} real calls is spent`);
        stats.live++;
        saveStats();
        const drop = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", ...CREDENTIALS, cfg.auth.toLowerCase()]);
        const headers = {};
        for (const [k, v] of Object.entries(req.headers))
            if (v !== undefined && !drop.has(k))
                headers[k] = Array.isArray(v) ? v.join(", ") : v;
        headers["accept-encoding"] = "identity";
        if (cfg.auth.toLowerCase() === "bearer")
            headers.authorization = `Bearer ${secret}`;
        else
            headers[cfg.auth.toLowerCase()] = secret;
        let answer;
        try {
            const r = await fetch(target, { method, headers, redirect: "manual", ...(["GET", "HEAD"].includes(method) ? {} : { body: new Uint8Array(body) }) });
            const raw = Buffer.from(await r.arrayBuffer());
            const text = raw.toString("utf8");
            const clean = Buffer.from(text, "utf8").equals(raw) ? Buffer.from(redact(text, secret), "utf8") : raw;
            const kept = {};
            r.headers.forEach((v, k) => {
                if (!TRANSFER.has(k))
                    kept[k] = redact(v, secret);
            });
            answer = { status: r.status, headers: kept, ...bodyOf(clean) };
        }
        catch (err) {
            return send(res, { status: 502, headers: { "content-type": "application/json" }, text: JSON.stringify({ type: "error", error: { type: "gespann_upstream", message: `${cfg.name} did not answer: ${err.message}` } }) });
        }
        // Only answers worth replaying: a 5xx or 429 is the provider's bad moment, not its answer.
        if (cfg.write && answer.status < 500 && answer.status !== 429) {
            const rec = readRecording([cfg.write], id) ?? { request: { method, path, body: sent }, responses: [] };
            rec.responses.push(answer);
            writeFileSync(fileOf(cfg.write, id), `${JSON.stringify(rec, null, 1)}\n`);
        }
        send(res, answer);
    };
    const server = createServer((req, res) => {
        handle(req, res).catch((err) => {
            if (!res.headersSent)
                refuse(res, "gespann_proxy", err.message);
            else
                res.destroy();
        });
    });
    await new Promise((ok, fail) => {
        server.once("error", fail);
        server.listen(cfg.port ?? 0, "127.0.0.1", () => ok());
    });
    const addr = server.address();
    return {
        url: `http://127.0.0.1:${addr.port}${prefix}`,
        stats,
        close: () => new Promise((ok) => server.close(() => ok())),
    };
}
/** The counts a proxy left in its stats file; zeros when it never started. */
export function readStats(file) {
    try {
        const s = JSON.parse(readFileSync(file, "utf8"));
        return { replayed: s.replayed ?? 0, live: s.live ?? 0, missed: s.missed ?? 0, overBudget: s.overBudget ?? 0 };
    }
    catch {
        return { replayed: 0, live: 0, missed: 0, overBudget: 0 };
    }
}
