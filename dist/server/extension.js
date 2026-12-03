var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
export const isWait = (a) => !!a && typeof a === "object" && Number.isFinite(a.waitMs) && a.waitMs > 0;
/** The module's priority for an owner; 0 when it has none or answers with something unusable. */
export function priorityFor(module, owner) {
    if (!module?.priority)
        return 0;
    try {
        const p = module.priority(owner);
        return Number.isInteger(p) ? p : 0;
    }
    catch (err) {
        console.error(JSON.stringify({ level: "error", at: `${module.name} priority`, owner: owner.login, message: err instanceof Error ? err.message : String(err) }));
        return 0;
    }
}
/** The module's cap for an owner; null when it has none or answers with something unusable. */
export function capFor(module, owner) {
    if (!module?.jobCap)
        return null;
    try {
        const c = module.jobCap(owner);
        if (!c || !Number.isInteger(c.jobs) || c.jobs < 0)
            return null;
        return { jobs: c.jobs, reason: String(c.reason ?? "") };
    }
    catch (err) {
        console.error(JSON.stringify({ level: "error", at: `${module.name} jobCap`, owner: owner.login, message: err instanceof Error ? err.message : String(err) }));
        return null;
    }
}
export async function loadServerModule(path, env = process.env) {
    if (!path)
        return null;
    const file = resolve(path);
    const mod = (await import(__rewriteRelativeImportExtension(pathToFileURL(file).href)));
    if (typeof mod.default !== "function")
        throw new Error(`SERVER_MODULE ${file} has no default export function`);
    const m = await mod.default(env);
    if (!m || typeof m.name !== "string")
        throw new Error(`SERVER_MODULE ${file} returned no module with a name`);
    return m;
}
