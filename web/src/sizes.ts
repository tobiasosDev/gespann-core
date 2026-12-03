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
export type PublishedCuts = { from: string; id: string; file: string }[];

export function cutsOf(files: string[], file: string | null | undefined, mapped?: PublishedCuts): { size: Size; file: string }[] {
  if (!file) return [];
  if (mapped) return SIZES.flatMap((size) => mapped.filter((c) => c.from === file && c.id === size.id && files.includes(c.file)).map((c) => ({ size, file: c.file })));
  const own = files.flatMap((f) => {
    const s = sizeOfFile(f);
    return s && s.from === file ? [{ size: s.size, file: f }] : [];
  });
  return SIZES.flatMap((size) => own.filter((c) => c.size.id === size.id));
}

/** Width share of a size in a row where every size has the same height. */
export const aspect = (s: Size) => s.width / s.height;

export const sizeLabel = (s: Size) => `${s.name} ${s.width}x${s.height}`;
