import { Worker } from "node:worker_threads";

/** A stalled telemetry sink has a fixed memory budget and cannot keep the process alive. */
export class BestEffortWriter<T, R = undefined> {
  private worker?: Worker;
  private stopping?: Promise<number | void>;
  private seq = 0;
  private pending = new Map<number, { event: T; received?: (result: R) => void }>();
  private waiters = new Set<() => void>();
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

  private notifyIdle() {
    if (this.pending.size) return;
    for (const waiter of this.waiters) waiter();
  }

  /** Wait briefly for queued telemetry to settle. Never holds the process past timeoutMs. */
  drain(timeoutMs: number): Promise<boolean> {
    if (!this.pending.size) return Promise.resolve(true);
    if (this.stopping) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (drained: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(onIdle);
        resolve(drained);
      };
      const onIdle = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.waiters.add(onIdle);
    });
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
          this.notifyIdle();
        });
        // Node emits exit after error. Mark each unacknowledged event once.
        worker.on("error", () => {});
        worker.on("exit", () => {
          for (const pending of this.pending.values()) this.failed(pending.event);
          this.pending.clear();
          this.worker = undefined;
          this.notifyIdle();
        });
        worker.unref();
        this.worker = worker;
      }
      this.pending.set(seq, { event, received });
      this.worker.postMessage({ seq, event });
    } catch {
      this.pending.delete(seq);
      this.failed(event);
      this.notifyIdle();
    }
  }
}
