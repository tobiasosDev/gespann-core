import patterns from "./output-patterns.json" with { type: "json" };

const formats = Object.entries(patterns).map(([kind, pattern]) => [kind, new RegExp(pattern, "g")] as const);
const escape = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function outputFilter(values: Iterable<string> = []): (text: string) => string {
  const alternatives = [...new Set([...values].filter(Boolean).flatMap((value) => [
    value, JSON.stringify(value).slice(1, -1), new URLSearchParams([["", value]]).toString().slice(1),
    new URLSearchParams([["", value]]).toString().slice(1).replaceAll("+", "%20"), ...value.split(/\r?\n/),
  ]))].filter(Boolean).sort((a, b) => b.length - a.length);
  const stored = alternatives.length ? new RegExp(alternatives.map(escape).join("|"), "g") : undefined;
  return (text) => {
    if (stored) text = text.replace(stored, (value: string, at: number, source: string) => {
      if (value.length < 8 && /[A-Za-z0-9_]/.test((source[at - 1] ?? "") + (source[at + value.length] ?? ""))) return value;
      return "[redacted run credential]";
    });
    for (const [kind, format] of formats) text = text.replace(format, `[redacted ${kind}]`);
    return text;
  };
}
