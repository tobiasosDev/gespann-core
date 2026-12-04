import { outputFilter } from "./output.ts";

const begin = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const end = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/;

/** A service can outlive prepare. Bound retained input even when it writes no newline. */
export async function* filteredOutput(chunks: AsyncIterable<string>, values: string[], seed?: string, privateContinuation?: (text: string) => void) {
  const redact = outputFilter(values, seed);
  const retain = Math.max(4096, ...values.map((v) => Buffer.byteLength(v) * 6 + 256));
  const prefixes = values.filter(Boolean).flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url")]);
  let pending = "";
  let inKey = false;
  let keyBytes = 0;
  let shortKeyLine = false;
  for await (const chunk of chunks) {
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (inKey) {
        const line = pending.slice(0, newline < 0 ? undefined : newline);
        if (!end.test(line) && (shortKeyLine || /[^A-Za-z0-9+/=\r]/.test(line))) {
          inKey = false;
          shortKeyLine = false;
          yield "[truncated private key]\n";
          continue;
        }
        if (newline < 0 && pending.length < retain) break;
        shortKeyLine = newline >= 0 && line.length > 0 && line.trimEnd().length < 40;
        const bytes = Buffer.byteLength(line) + Number(newline >= 0);
        if (keyBytes + bytes > 64 * 1024) {
          if (keyBytes <= 64 * 1024) yield "[truncated private key; continuation in private run files]\n";
          privateContinuation?.(line + (newline >= 0 ? "\n" : ""));
        }
        keyBytes += bytes;
        pending = newline < 0 ? "" : pending.slice(newline + 1);
        if (end.test(line)) inKey = false;
        continue;
      }
      const start = begin.exec(pending);
      if (start) {
        yield redact(pending.slice(0, start.index)) + "[redacted private key]\n";
        pending = pending.slice(start.index + start[0].length).replace(/^\r?\n/, "");
        inKey = true;
        keyBytes = 0;
        shortKeyLine = false;
        continue;
      }
      pending = redact(pending);
      const lastLine = pending.lastIndexOf("\n");
      if (lastLine >= 0) {
        const before = pending.slice(0, lastLine + 1);
        const normalized = before.slice(-retain).replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\r\n]/g, "");
        const split = prefixes.some((v) => {
          for (let i = 1; i < Math.min(v.length, normalized.length + 1); i++) if (normalized.endsWith(v.slice(0, i))) return true;
          return false;
        });
        if (!split) { yield before; pending = pending.slice(lastLine + 1); continue; }
      }
      if (pending.length > 2 * retain) {
        const cut = pending.length - retain;
        yield pending.slice(0, cut);
        pending = pending.slice(cut);
      }
      break;
    }
  }
  if (inKey) yield "[truncated private key]";
  else if (pending) yield redact(pending);
}
