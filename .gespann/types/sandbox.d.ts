// Compatibility contract for fixture runs against revisions before the Rust orchestrator.
type CommandResult = { exitCode: number | null; stdout: string; stderr: string };
export class ShellSandboxes {
  exec(id: string, command: string, timeoutSeconds?: number): Promise<CommandResult>;
}
export function prelude(home: string): string;
export function spawnCollect(command: string, args: string[], options: import("node:child_process").SpawnOptions): Promise<CommandResult>;
