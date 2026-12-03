// Compatibility contract for fixture runs against revisions before the Rust orchestrator.
type SandboxProvider = {
  forLogin(login?: string): { spec: string; sandboxes: unknown; parallel: { jobs: number } } | null;
};
export function createPool(config: unknown): Promise<SandboxProvider>;
export function createSandboxes(config: unknown): Promise<unknown>;
