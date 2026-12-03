import { claude } from "./claude.js";
import { codex } from "./codex.js";
export const adapters = { claude, codex };
export function adapterFor(name) {
    const a = adapters[name];
    if (!a)
        throw new Error(`unknown agent "${name}" (claude, codex)`);
    return a;
}
