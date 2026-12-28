import type { Context, MiddlewareHandler } from "hono";

/** Counts streamed bytes even when Content-Length is absent or disagrees. */
export async function readBoundedBody(request: Pick<Request, "headers" | "body">, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) {
    void request.body?.cancel().catch(() => {});
    return null;
  }
  const reader = request.body?.getReader();
  let bytes = new Uint8Array(0);
  if (!reader) return bytes;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, size);
      const end = size + value.byteLength;
      if (end > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      if (end > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size = end;
    }
  } finally {
    reader.releaseLock();
  }
}

export const bodyTooLarge = (c: Context) => c.json({ error: "request body too large" }, 413);

export function boundedBody(maxBytes: number, rejected: (c: Context) => Response = bodyTooLarge): MiddlewareHandler {
  return async (c, next) => {
    if (!c.req.raw.body) return next();
    const bytes = await readBoundedBody(c.req.raw, maxBytes);
    if (!bytes) return rejected(c);
    c.req.raw = new Request(c.req.raw, { body: bytes });
    return next();
  };
}
