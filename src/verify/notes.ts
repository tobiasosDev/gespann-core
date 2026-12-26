/**
 * Keeps large project NOTES.md files from bloating every tester turn. Small notes stay inline;
 * larger ones keep their top overview and replace the rest with a line-numbered heading index
 * so the agent reads only sections relevant to the PR diff.
 */

export const MAX_INLINE_NOTES = 4000;
const MAX_PREAMBLE = 2400;

export interface NotesSection {
  level: number;
  title: string;
  startLine: number;
  endLine: number;
}

/** Extracts markdown `##` / `###` sections with 1-based inclusive line ranges. */
export function indexNotes(text: string): { preamble: string; sections: NotesSection[]; totalLines: number } {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const headings: { level: number; title: string; line: number }[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (m) headings.push({ level: (m[1] as string).length, title: m[2] as string, line: i + 1 });
  }
  const firstHeadingLine = headings[0]?.line ?? lines.length + 1;
  const preamble = lines
    .slice(0, firstHeadingLine - 1)
    .join("\n")
    .trim();
  const sections: NotesSection[] = headings.map((h, idx) => {
    const next = headings[idx + 1];
    return {
      level: h.level,
      title: h.title,
      startLine: h.line,
      endLine: next ? next.line - 1 : lines.length,
    };
  });
  return { preamble, sections, totalLines: lines.length };
}

/**
 * Returns `text` unchanged when short or without a sandbox path; otherwise returns its overview
 * plus a compact heading index pointing to `filePath`.
 */
export function compactNotes(text: string, filePath?: string, maxInline = MAX_INLINE_NOTES): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxInline || !filePath) return trimmed;

  const { preamble, sections, totalLines } = indexNotes(text);
  const parts: string[] = [];
  if (preamble) {
    parts.push(preamble.length <= MAX_PREAMBLE ? preamble : `${preamble.slice(0, MAX_PREAMBLE).trimEnd()}\n…`);
  }
  if (sections.length) {
    parts.push(
      `Additional sections in ${filePath} (${totalLines} lines total — read only sections relevant to this PR with \`sed -n 'START,ENDp' ${filePath}\` or \`rg -n <term> ${filePath}\`):`,
      ...sections.map((s) => `${"  ".repeat(s.level - 2)}- ${s.title} (L${s.startLine}-${s.endLine})`),
    );
  } else {
    parts.push(`Full project notes are in ${filePath} (${totalLines} lines). Search only what matches the PR diff with \`rg -n <term> ${filePath}\`.`);
  }
  return parts.join("\n");
}
