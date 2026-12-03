import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { adapterFor } from "./adapters/index.js";
import { gate } from "./gate.js";
import { dataDir, gitOk, now } from "./util.js";
/** Checks the stop hook runs. Empty until the verdict back channel lands. */
export const stopChecks = [];
export function handle(input, checks = stopChecks) {
    if (input.event !== "stop")
        return {};
    const root = gitOk(input.cwd, ["rev-parse", "--show-toplevel"])?.trim();
    if (!root)
        return {};
    return gate(root, input, checks);
}
/** Entry for `gespann hook <agent> <event>`. Never breaks the agent: errors go to a log. */
export function runHook(agentName, eventArg) {
    let reply = {};
    let cwd = process.cwd();
    try {
        const rawText = readFileSync(0, "utf8");
        const raw = (rawText.trim() ? JSON.parse(rawText) : {});
        const input = adapterFor(agentName).parse(raw, eventArg);
        cwd = input.cwd;
        reply = handle(input);
    }
    catch (err) {
        try {
            const root = gitOk(cwd, ["rev-parse", "--show-toplevel"])?.trim();
            if (root) {
                const dir = dataDir(root);
                mkdirSync(dir, { recursive: true });
                appendFileSync(join(dir, "errors.log"), `${now()} ${agentName} ${eventArg}: ${err.stack ?? err}\n`);
            }
        }
        catch {
            // nothing left to report to
        }
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
}
