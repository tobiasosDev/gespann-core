// Compatibility contract for fixture runs against revisions before the Rust orchestrator.
export const STALE_MS: number | undefined;
export function startWorker(deps: unknown, provider?: number | ((ownerId: number) => unknown)): void;
