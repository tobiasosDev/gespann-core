import { outputFilter } from "./output.ts";

const begin = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const end = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const endSuffix = "PRIVATE KEY-----";
const escapedUnit = /(?:[A-Za-z0-9+/=]|\\+(?:[rn/]|u00(?:0[aAdD]|2[bBfF]|3[dD])))/;
const escapedBody = new RegExp(`^${escapedUnit.source}*`);
const escapedStart = new RegExp(`^${escapedUnit.source}`);
const partialEscape = /^\\+(?:u(?:0(?:0[023]?)?)?)?$/;

function couldBeEndPrefix(text: string): boolean {
  if (!text || text.length > 64) return false;
  if ("-----END ".startsWith(text)) return true;
  if (!text.startsWith("-----END ")) return false;
  const tail = text.slice("-----END ".length);
  if (endSuffix.startsWith(tail)) return true;
  const space = tail.indexOf(" ");
  if (space < 0) return /^[A-Z0-9]+$/.test(tail);
  return /^[A-Z0-9]+$/.test(tail.slice(0, space)) && endSuffix.startsWith(tail.slice(space + 1));
}

/** A service can outlive prepare. Bound retained input even when it writes no newline. */
export async function* filteredOutput(chunks: AsyncIterable<string>, values: string[], seed?: string, privateContinuation?: (text: string) => void) {
  const redact = outputFilter(values, seed);
  const retain = Math.max(4096, ...values.map((v) => Buffer.byteLength(v) * 6 + 256));
  const prefixes = values.filter(Boolean).flatMap((v) => [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url")]);
  let pending = "";
  let inKey = false;
  let escapedKey: boolean | null = null;
  let keyBytes = 0;
  let shortKeyLine = false;
  const recordKeyBytes = (part: string): string | null => {
    const bytes = Buffer.byteLength(part);
    let notice: string | null = null;
    if (keyBytes + bytes > 64 * 1024) {
      if (keyBytes <= 64 * 1024) notice = "[truncated private key; continuation in private run files]\n";
      privateContinuation?.(part);
    }
    keyBytes += bytes;
    return notice;
  };
  for await (const chunk of chunks) {
    pending += chunk;
    for (;;) {
      const newline = pending.indexOf("\n");
      if (inKey) {
        if (escapedKey === null) {
          if (pending === "" || pending === "\r") break;
          if (partialEscape.test(pending)) {
            if (pending.length >= retain) {
              const drain = pending.length - 64;
              const notice = recordKeyBytes(pending.slice(0, drain));
              if (notice) yield notice;
              pending = pending.slice(drain);
            }
            break;
          }
          if (/^\r?\n/.test(pending)) {
            escapedKey = false;
            pending = pending.replace(/^\r?\n/, "");
            yield "\n";
            continue;
          }
          if (escapedStart.test(pending)) {
            escapedKey = true;
            continue;
          }
          const immediateEnd = end.exec(pending);
          if (immediateEnd?.index === 0) {
            pending = pending.slice(immediateEnd[0].length);
            inKey = false;
            continue;
          }
          if (couldBeEndPrefix(pending)) break;
          inKey = false;
          yield "[truncated private key]";
          continue;
        }
        if (escapedKey) {
          const bodyLen = escapedBody.exec(pending)![0].length;
          const rest = pending.slice(bodyLen);
          const finish = end.exec(rest);
          if (finish?.index === 0) {
            const consumed = pending.slice(0, bodyLen + finish[0].length);
            const notice = recordKeyBytes(consumed);
            if (notice) yield notice;
            pending = rest.slice(finish[0].length);
            inKey = false;
            escapedKey = null;
            shortKeyLine = false;
            continue;
          }
          if (rest === "") {
            if (pending.length < retain) break;
            const notice = recordKeyBytes(pending);
            if (notice) yield notice;
            pending = "";
            break;
          }
          if (partialEscape.test(rest) || couldBeEndPrefix(rest)) {
            if (bodyLen > 0) {
              const notice = recordKeyBytes(pending.slice(0, bodyLen));
              if (notice) yield notice;
              pending = rest;
            }
            if (partialEscape.test(pending) && pending.length >= retain) {
              const drain = pending.length - 64;
              const notice = recordKeyBytes(pending.slice(0, drain));
              if (notice) yield notice;
              pending = pending.slice(drain);
            }
            break;
          }
          if (bodyLen > 0) {
            const notice = recordKeyBytes(pending.slice(0, bodyLen));
            if (notice) yield notice;
          }
          pending = rest;
          inKey = false;
          escapedKey = null;
          shortKeyLine = false;
          yield "[truncated private key]";
          continue;
        }
        const line = pending.slice(0, newline < 0 ? undefined : newline);
        const finish = end.exec(line);
        if (!finish) {
          if (newline < 0 && couldBeEndPrefix(line)) break;
          if (shortKeyLine || /[^A-Za-z0-9+/=\r]/.test(line)) {
            inKey = false;
            escapedKey = null;
            shortKeyLine = false;
            yield "[truncated private key]\n";
            continue;
          }
          if (newline < 0 && pending.length < retain) break;
        }
        if (finish) {
          const afterEnd = line.slice(finish.index + finish[0].length);
          const endWholeLine = afterEnd.replace(/\r$/, "") === "";
          const consumed = endWholeLine
            ? line + (newline >= 0 ? "\n" : "")
            : line.slice(0, finish.index + finish[0].length);
          const notice = recordKeyBytes(consumed);
          if (notice) yield notice;
          pending = endWholeLine
            ? (newline < 0 ? "" : pending.slice(newline + 1))
            : pending.slice(finish.index + finish[0].length);
          inKey = false;
          escapedKey = null;
          shortKeyLine = false;
          continue;
        }
        shortKeyLine = newline >= 0 && line.length > 0 && line.trimEnd().length < 40;
        const notice = recordKeyBytes(line + (newline >= 0 ? "\n" : ""));
        if (notice) yield notice;
        pending = newline < 0 ? "" : pending.slice(newline + 1);
        continue;
      }
      const start = begin.exec(pending);
      if (start) {
        yield redact(pending.slice(0, start.index)) + "[redacted private key]";
        pending = pending.slice(start.index + start[0].length);
        inKey = true;
        escapedKey = null;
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
