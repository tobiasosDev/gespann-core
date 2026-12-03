import { join } from "node:path";
import { adapters } from "./adapters/index.js";
import { readJson, writeJson } from "./util.js";
/** Exactly the commands gespann writes or wrote; any other hook stays, whatever it mentions. */
const OURS = new Set(Object.values(adapters).flatMap((a) => [...a.hooks.map((h) => h.command), ...a.legacy]));
const isOurs = (h) => typeof h.command === "string" && OURS.has(h.command);
function withoutOurs(hooks) {
    const out = {};
    for (const [event, groups] of Object.entries(hooks)) {
        const kept = groups.map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length > 0);
        if (kept.length)
            out[event] = kept;
    }
    return out;
}
/** Merge our hooks into the agent's project config. Idempotent; other hooks stay untouched. */
export function installHooks(root, adapter) {
    const path = join(root, adapter.configPath);
    const config = readJson(path) ?? {};
    const hooks = withoutOurs(config.hooks ?? {});
    for (const spec of adapter.hooks) {
        const entry = { type: "command", command: spec.command, ...(spec.timeout ? { timeout: spec.timeout } : {}) };
        hooks[spec.event] = [...(hooks[spec.event] ?? []), { hooks: [entry] }];
    }
    writeJson(path, { ...config, hooks });
    return adapter.configPath;
}
export function uninstallHooks(root, adapter) {
    const path = join(root, adapter.configPath);
    const config = readJson(path);
    if (!config?.hooks)
        return;
    writeJson(path, { ...config, hooks: withoutOurs(config.hooks) });
}
export function hooksInstalled(root, agent) {
    const config = readJson(join(root, adapters[agent].configPath));
    return Object.values(config?.hooks ?? {}).some((groups) => groups.some((g) => (g.hooks ?? []).some(isOurs)));
}
