export function hookCommand(agent, event) {
    return `command -v gespann >/dev/null 2>&1 && gespann hook ${agent} ${event} || true`;
}
export function str(v) {
    return typeof v === "string" ? v : undefined;
}
export function parseStop(agent, raw, eventArg) {
    return {
        agent,
        event: eventArg === "stop" ? "stop" : "other",
        session: str(raw.session_id) ?? "unknown",
        cwd: str(raw.cwd) ?? process.cwd(),
        transcript: str(raw.transcript_path),
        stopHookActive: raw.stop_hook_active === true,
    };
}
