/** The screen sizes a project can choose, as in src/verify/viewports.ts, smallest first. */
export const SIZES = [
  { id: "phone-s", name: "Small phone", width: 375, height: 667 },
  { id: "phone-l", name: "Large phone", width: 430, height: 932 },
  { id: "tablet", name: "Tablet", width: 768, height: 1024 },
  { id: "laptop", name: "Laptop", width: 1280, height: 800 },
  { id: "desktop", name: "Desktop", width: 1440, height: 900 },
  { id: "desktop-l", name: "Large desktop", width: 1920, height: 1080 },
] as const;

export type Size = (typeof SIZES)[number];

/** A screenshot or video of the mirror cut to one size: `checkout.size-phone-s.png` (src/verify/sizes.ts). */
export function sizeOfFile(file: string): { from: string; size: Size } | null {
  const m = /^(.+)\.size-([a-z0-9-]+)(\.[a-z0-9]+)$/i.exec(file);
  const size = m && SIZES.find((s) => s.id === m[2]);
  return m && size ? { from: `${m[1]}${m[3]}`, size } : null;
}

/** The cut-outs of `file` among the run's files, smallest size first. */
export function cutsOf(files: string[], file: string | null | undefined): { size: Size; file: string }[] {
  if (!file) return [];
  const own = files.flatMap((f) => {
    const s = sizeOfFile(f);
    return s && s.from === file ? [{ size: s.size, file: f }] : [];
  });
  return SIZES.flatMap((size) => own.filter((c) => c.size.id === size.id));
}

/** Width share of a size in a row where every size has the same height. */
export const aspect = (s: Size) => s.width / s.height;

export const sizeLabel = (s: Size) => `${s.name} ${s.width}x${s.height}`;

/**
 * The sizes a check names, as the tester writes them at the start of `expect` or `observed`:
 * "[Small phone 375x667] the menu does not open", or several in one bracket. Smallest first.
 */
export function sizesNamed(...texts: (string | null | undefined)[]): Size[] {
  const parts = texts.flatMap((t) => {
    const m = /^\s*\[([^\]]+)\]/.exec(t ?? "");
    return m?.[1] ? m[1].toLowerCase().split(/[,;]| and /).map((x) => x.trim()) : [];
  });
  // A part with dimensions names its size by them ("Large desktop 1920x1080" is not "Desktop"); otherwise by its name.
  const named = (s: Size, part: string) => (/\d+\s*x\s*\d+/.test(part) ? part.replace(/\s/g, "").includes(`${s.width}x${s.height}`) : part === s.name.toLowerCase());
  return SIZES.filter((s) => parts.some((p) => named(s, p)));
}

/**
 * The one cut of a screenshot that proves a check best: the smallest size the check names, else the smallest
 * size there is (a check that names none failed at every size). The screenshot itself when it was not cut.
 */
export function proofCut(files: string[], file: string, named: Size[] = []): { file: string; size: Size | null } {
  const cuts = cutsOf(files, file);
  const pick = cuts.find((c) => named.some((s) => s.id === c.size.id)) ?? cuts[0];
  return pick ? { file: pick.file, size: pick.size } : { file, size: null };
}
