import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { useKit } from "./kits.js";
import { PRESETS } from "./proxy.js";
/** An access name: an environment variable of upper-case letters, digits and `_`, not one of gespann's own. */
export const ACCESS_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export class RecipeError extends Error {
    problems;
    constructor(problems) {
        super(`invalid recipe:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
        this.problems = problems;
    }
}
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
/** Reads one mapping and collects every problem instead of stopping at the first. */
class Reader {
    o;
    at;
    problems;
    constructor(o, at, problems) {
        this.o = o;
        this.at = at;
        this.problems = problems;
    }
    path(k) {
        return this.at ? `${this.at}.${k}` : k;
    }
    str(k, required = false) {
        const v = this.o[k];
        if (v === undefined || v === null) {
            if (required)
                this.problems.push(`${this.path(k)}: required`);
            return required ? "" : undefined;
        }
        if (typeof v !== "string" || !v.trim()) {
            this.problems.push(`${this.path(k)}: must be a non-empty string`);
            return required ? "" : undefined;
        }
        return v;
    }
    num(k, fallback) {
        const v = this.o[k];
        if (v === undefined)
            return fallback;
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
            this.problems.push(`${this.path(k)}: must be a positive number`);
            return fallback;
        }
        return v;
    }
    bool(k, fallback) {
        const v = this.o[k];
        if (v === undefined)
            return fallback;
        if (typeof v !== "boolean") {
            this.problems.push(`${this.path(k)}: must be true or false`);
            return fallback;
        }
        return v;
    }
    strings(k) {
        const v = this.o[k];
        if (v === undefined || v === null)
            return [];
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) {
            this.problems.push(`${this.path(k)}: must be a list of strings`);
            return [];
        }
        return v;
    }
    value(k) {
        return this.o[k];
    }
    obj(k, required = false) {
        const v = this.o[k];
        if (v === undefined || v === null) {
            if (required)
                this.problems.push(`${this.path(k)}: required`);
            return undefined;
        }
        if (!isObj(v)) {
            this.problems.push(`${this.path(k)}: must be a mapping`);
            return undefined;
        }
        return new Reader(v, this.path(k), this.problems);
    }
    /** Reports every field not in `allowed`: a typo must not silently drop a setting. */
    fields(allowed) {
        for (const k of Object.keys(this.o))
            if (!allowed.includes(k))
                this.problems.push(`${this.path(k)}: unknown field`);
        return this;
    }
    list(k) {
        const v = this.o[k];
        if (v === undefined || v === null)
            return [];
        if (!Array.isArray(v)) {
            this.problems.push(`${this.path(k)}: must be a list`);
            return [];
        }
        return v.flatMap((x, i) => {
            if (isObj(x))
                return [new Reader(x, `${this.path(k)}[${i}]`, this.problems)];
            this.problems.push(`${this.path(k)}[${i}]: must be a mapping`);
            return [];
        });
    }
}
function step(r, extra = []) {
    r.fields(["name", "run", ...extra]);
    return { name: r.str("name", true), run: r.str("run", true) };
}
/**
 * `proxy: anthropic` (a preset) or a mapping: `upstream`, `url` and `auth`, or a `preset` that fills
 * them, plus `recordings`, `live`, `budget`, `ignore`.
 */
function proxySpec(a, problems) {
    const at = a.path("proxy");
    const v = a.value("proxy");
    if (v === undefined)
        return undefined;
    if (v === null || v === "") {
        problems.push(`${at}: empty; a preset such as anthropic, or a mapping`);
        return undefined;
    }
    const known = Object.keys(PRESETS).join(", ");
    if (typeof v === "string") {
        const p = PRESETS[v];
        if (!p)
            problems.push(`${at}: unknown preset "${v}"; known: ${known}`);
        return p ? { ...p, live: "miss", budget: 50, ignore: [] } : undefined;
    }
    const r = a.obj("proxy");
    if (!r)
        return undefined;
    r.fields(["preset", "upstream", "url", "auth", "recordings", "live", "budget", "ignore"]);
    const presetName = r.str("preset");
    const preset = presetName ? PRESETS[presetName] : undefined;
    if (presetName && !preset)
        problems.push(`${at}.preset: unknown preset "${presetName}"; known: ${known}`);
    const upstream = r.str("upstream") ?? preset?.upstream;
    const url = r.str("url") ?? preset?.url;
    const auth = r.str("auth") ?? preset?.auth;
    if (!upstream)
        problems.push(`${at}.upstream: required (the provider's base address), or a preset`);
    else if (!/^https?:\/\/[^/\s]+/.test(upstream))
        problems.push(`${at}.upstream: an http(s):// address`);
    if (!url)
        problems.push(`${at}.url: required (the variable the app reads for the provider's address), or a preset`);
    else if (!ACCESS_NAME_RE.test(url) || url.startsWith("GESPANN_"))
        problems.push(`${at}.url: an environment variable in upper case, not starting with GESPANN_`);
    if (!auth)
        problems.push(`${at}.auth: required (bearer, or the header that carries the key), or a preset`);
    else if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(auth))
        problems.push(`${at}.auth: bearer, or a header name such as x-api-key`);
    const recordings = r.str("recordings");
    if (recordings && (recordings.startsWith("/") || recordings.split("/").includes("..")))
        problems.push(`${at}.recordings: a repo-relative directory`);
    const live = r.str("live") ?? "miss";
    if (live !== "miss" && live !== "never")
        problems.push(`${at}.live: miss or never`);
    return {
        upstream: upstream ?? "",
        url: url ?? "",
        auth: auth ?? "",
        ...(recordings ? { recordings } : {}),
        live: live === "never" ? "never" : "miss",
        budget: Math.floor(r.num("budget", 50)),
        ignore: r.strings("ignore"),
    };
}
/**
 * `uses`: a list of building block names, or single-key mappings with the block's options:
 * `- postgres` or `- postgres: { version: 16, seed: db/seed.sql }`.
 */
function kitUses(v, problems) {
    if (v === undefined || v === null)
        return [];
    if (!Array.isArray(v)) {
        problems.push("uses: must be a list of building blocks");
        return [];
    }
    const out = [];
    v.forEach((x, i) => {
        const at = `uses[${i}]`;
        let name;
        let options = {};
        if (typeof x === "string" && x.trim())
            name = x.trim();
        else if (isObj(x) && Object.keys(x).length === 1) {
            name = Object.keys(x)[0];
            const o = x[name];
            if (o !== null && !isObj(o)) {
                problems.push(`${at}.${name}: options must be a mapping`);
                return;
            }
            options = o ?? {};
        }
        else {
            problems.push(`${at}: a building block's name, or one name with its options`);
            return;
        }
        if (out.some((u) => u.kit === name)) {
            problems.push(`${at}: ${name} is used twice`);
            return;
        }
        const u = useKit(name, options, `${at}.${name}`);
        if (Array.isArray(u))
            problems.push(...u);
        else
            out.push(u);
    });
    return out;
}
export function parseRecipe(text) {
    const problems = [];
    let raw;
    try {
        raw = parse(text);
    }
    catch (err) {
        throw new RecipeError([`not valid YAML: ${err.message}`]);
    }
    if (!isObj(raw))
        throw new RecipeError(["the recipe must be a mapping"]);
    const top = new Reader(raw, "", problems).fields(["version", "trigger", "timeout", "mode", "uses", "setup", "services", "flags", "env", "replay", "alongside", "login", "seeds", "prompt", "access", "cleanup"]);
    if (raw.version !== 1)
        problems.push("version: must be 1");
    // `mode` is read no more: whether a FAIL blocks the merge is the project's merge gate, switched on
    // the project page. Recipes that still carry it stay valid.
    const t = top.obj("trigger", true)?.fields(["branches", "paths", "ignore", "label"]);
    const trigger = { branches: t?.strings("branches") ?? [], paths: t?.strings("paths") ?? [], ignore: t?.strings("ignore") ?? [] };
    const label = t?.str("label");
    if (label)
        trigger.label = label;
    if (t && trigger.paths.length === 0 && !label)
        problems.push("trigger: needs paths or a label, or no PR would ever run");
    const e = top.obj("env", true)?.fields(["up", "down", "url"]);
    const env = { up: e?.str("up", true) ?? "", down: e?.str("down", true) ?? "", url: e?.str("url", true) ?? "" };
    const services = top.list("services").map((s) => {
        const base = step(s, ["ready", "readyTimeout"]);
        const ready = s.str("ready");
        return { ...base, ...(ready ? { ready } : {}), readyTimeout: s.num("readyTimeout", 60) };
    });
    const alongside = top.list("alongside").map((a) => {
        const base = step(a, ["output", "required"]);
        const output = a.str("output");
        if (output && (output.includes("/") || output.startsWith(".")))
            problems.push(`${a.path("output")}: a file name in $GESPANN_WORK, no path`);
        return { ...base, ...(output ? { output } : {}), required: a.bool("required", true) };
    });
    const seeds = top.list("seeds").map((s) => ({ ...step(s, ["about"]), about: s.str("about", true) }));
    const uses = kitUses(top.value("uses"), problems);
    const names = [...services, ...alongside, ...seeds].map((x) => x.name);
    for (const n of new Set(names.filter((n, i) => n && names.indexOf(n) !== i)))
        problems.push(`name "${n}" is used twice`);
    const recipe = {
        version: 1,
        trigger,
        timeout: top.num("timeout", 25),
        uses,
        setup: top.list("setup").map((s) => step(s)),
        services,
        env,
        alongside,
        seeds,
        access: top.list("access").map((a) => {
            a.fields(["name", "about", "paths", "proxy"]);
            const name = a.str("name", true);
            if (name && (!ACCESS_NAME_RE.test(name) || name.startsWith("GESPANN_")))
                problems.push(`${a.path("name")}: an environment variable in upper case (A-Z, 0-9, _), not starting with GESPANN_`);
            const paths = a.strings("paths");
            if (!paths.length)
                problems.push(`${a.path("paths")}: needs the files of the code that talks to the service, or no PR would get the key`);
            const proxy = proxySpec(a, problems);
            return { name, about: a.str("about", true), paths, ...(proxy ? { proxy } : {}) };
        }),
        cleanup: top.list("cleanup").map((s) => step(s)),
    };
    const access = recipe.access.map((a) => a.name).filter(Boolean);
    for (const n of new Set(access.filter((n, i) => access.indexOf(n) !== i)))
        problems.push(`access "${n}" is listed twice`);
    const urls = recipe.access.flatMap((a) => (a.proxy?.url ? [a.proxy.url] : []));
    for (const n of new Set(urls.filter((n, i) => urls.indexOf(n) !== i)))
        problems.push(`proxy url "${n}" is used by two services`);
    for (const n of new Set(urls.filter((n) => access.includes(n))))
        problems.push(`proxy url "${n}" is also the name of a key`);
    const provided = uses.flatMap((u) => u.provides);
    for (const n of new Set(provided.filter((n, i) => provided.indexOf(n) !== i)))
        problems.push(`uses: two building blocks set ${n}`);
    for (const n of new Set(provided.filter((n) => access.includes(n) || urls.includes(n))))
        problems.push(`uses: ${n} is set by a building block and listed in access`);
    const f = top.obj("flags")?.fields(["run", "admin", "switch"]);
    if (f) {
        const admin = f.str("admin");
        const sw = f.str("switch");
        recipe.flags = { run: f.str("run", true), ...(admin ? { admin } : {}), ...(sw ? { switch: sw } : {}) };
    }
    const rp = top.obj("replay")?.fields(["misses"]);
    if (rp)
        recipe.replay = { misses: rp.str("misses", true) };
    const l = top.obj("login")?.fields(["path", "user", "password", "note"]);
    if (l) {
        const path = l.str("path");
        const note = l.str("note");
        recipe.login = { user: l.str("user", true), password: l.str("password", true), ...(path ? { path } : {}), ...(note ? { note } : {}) };
    }
    const prompt = top.str("prompt");
    if (prompt) {
        if (prompt.startsWith("/") || prompt.split("/").includes(".."))
            problems.push("prompt: a repo-relative path");
        recipe.prompt = prompt;
    }
    if (problems.length)
        throw new RecipeError(problems);
    return recipe;
}
export const RECIPE_PATH = ".gespann/verify.yml";
export function loadRecipe(file) {
    return parseRecipe(readFileSync(file, "utf8"));
}
/**
 * `gespann verify recipe`: one JSON line for the orchestrator, the recipe's timeout (minutes) and
 * prompt addendum, or why the file is no valid recipe.
 */
export function recipeLine(file) {
    try {
        const r = loadRecipe(file);
        return JSON.stringify({ ok: true, timeout: r.timeout, prompt: r.prompt ?? null });
    }
    catch (err) {
        return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
}
