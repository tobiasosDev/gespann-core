import { type Adapter, type Agent, hookCommand } from "./types.ts";

const make = (agent: Agent, configPath: string, legacy: string[]): Adapter => ({
  agent,
  configPath,
  stopCommand: hookCommand(agent, "stop"),
  legacy: legacy.map((e) => hookCommand(agent, e)),
});

export const adapters: Record<Agent, Adapter> = {
  claude: make("claude", ".claude/settings.json", ["session-start", "post-tool", "post-tool-failure", "session-end"]),
  codex: make("codex", ".codex/hooks.json", ["session-start", "post-tool", "session-end"]),
};

export function adapterFor(name: string): Adapter {
  const a = adapters[name as Agent];
  if (!a) throw new Error(`unknown agent "${name}" (claude, codex)`);
  return a;
}
