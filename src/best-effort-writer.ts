import { Worker } from "node:worker_threads";

/** A stalled telemetry sink has a fixed memory budget and cannot keep the process alive. */
export class BestEffortWriter<T, R = undefined> {
  private worker?: Worker;
  private stopping?: Promise<number | void>;
  private seq = 0;
  private pending = new Map<number, { event: T; received?: (result: R) => void }>();
  private url: URL;
  private data: unknown;
  private failed: (event: T) => void;

  constructor(url: URL, data: unknown, failed: (event: T) => void) {
    this.url = url;
    this.data = data;
    this.failed = failed;
  }

  get hasPending() {
    return this.pending.size > 0;
  }

  /** Pending telemetry is best effort. Wait for the worker to release its handles. */
  async close(): Promise<void> {
    this.stopping ??= this.worker?.terminate() ?? Promise.resolve();
    await this.stopping;
  }

  send(event: T, received?: (result: R) => void) {
    if (this.stopping) return;
    if (this.pending.size >= 128) {
      this.failed(event);
      return;
    }
    const seq = ++this.seq;
    try {
      if (!this.worker) {
        const worker = new Worker(this.url, { workerData: this.data });
        worker.on("message", ({ seq, ok, result }: { seq: number; ok: boolean; result: R }) => {
          const pending = this.pending.get(seq);
          if (pending) {
            if (ok) pending.received?.(result);
            else this.failed(pending.event);
          }
          this.pending.delete(seq);
        });
        // Node emits exit after error. Mark each unacknowledged event once.
        worker.on("error", () => {});
        worker.on("exit", () => {
          for (const pending of this.pending.values()) this.failed(pending.event);
          this.pending.clear();
          this.worker = undefined;
        });
        worker.unref();
        this.worker = worker;
      }
      this.pending.set(seq, { event, received });
      this.worker.postMessage({ seq, event });
    } catch {
      this.pending.delete(seq);
      this.failed(event);
    }
  }
}
