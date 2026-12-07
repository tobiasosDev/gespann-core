/**
 * Single source of truth for the gespann mark, wordmark, lockup, and favicon.
 *
 * Mark ("Gespann-Klammer"): two identical interlocking rounded brackets rotated
 * 180° around (32, 32) on a 64×64 grid, built analytically from lines and quarter-
 * circle arcs (r = 4.5). One colour via `currentColor`.
 *
 * Wordmark: "gespann" outlined from Archivo SemiBold (weight 600, OFL-1.1).
 * Regenerate derived files (web/public/favicon.svg) with `node scripts/render-brand.ts`.
 */

export const MARK_VIEWBOX = "0 0 64 64";

export const MARK_PATH =
  "M10.5 6H42.5A4.5 4.5 0 0 1 47 10.5V23A4.5 4.5 0 0 1 42.5 27.5H40A4.5 4.5 0 0 1 35.5 23V17.5H17.5V34.5A4.5 4.5 0 0 1 13 39H10.5A4.5 4.5 0 0 1 6 34.5V10.5A4.5 4.5 0 0 1 10.5 6Z" +
  "M53.5 58H21.5A4.5 4.5 0 0 1 17 53.5V41A4.5 4.5 0 0 1 21.5 36.5H24A4.5 4.5 0 0 1 28.5 41V46.5H46.5V29.5A4.5 4.5 0 0 1 51 25H53.5A4.5 4.5 0 0 1 58 29.5V53.5A4.5 4.5 0 0 1 53.5 58Z";

export const WORDMARK_PATH =
  "M15.2 18.2Q11.7 18.2 8.6 16.8Q5.5 15.4 3.6 12.65Q1.7 9.9 1.7 5.9Q1.7 1.5 4.25 -1.05Q6.8 -3.6 9.9 -4.9Q7.6 -6.1 6.15 -8.1Q4.7 -10.1 4.7 -12.9Q4.7 -16.7 7.5 -18.95Q10.3 -21.2 13.9 -21.9Q10.2 -24.2 8.25 -27.8Q6.3 -31.4 6.3 -36Q6.3 -41.5 8.95 -45.45Q11.6 -49.4 16.7 -51.6Q21.8 -53.8 29 -53.8Q31.9 -53.8 34.6 -53.4Q37.3 -53 39.5 -52.2Q43 -54.3 44.3 -56.95Q45.6 -59.6 45.7 -61.3L57.6 -61.3Q57.6 -57.8 56.25 -55.1Q54.9 -52.4 52.5 -50.65Q50.1 -48.9 46.7 -48.1Q49.2 -45.9 50.5 -42.8Q51.8 -39.7 51.8 -36Q51.8 -30.5 49.25 -26.5Q46.7 -22.5 41.75 -20.3Q36.8 -18.1 29.6 -18.1L21.5 -18.1Q19.4 -18.1 18.25 -17.2Q17.1 -16.3 17.1 -14.7Q17.1 -13.4 18.15 -12.4Q19.2 -11.4 21.1 -11.4L44.1 -11.4Q50 -11.4 53.85 -7.55Q57.7 -3.7 57.7 2.3Q57.7 6.8 55.35 10.4Q53 14 48.8 16.1Q44.6 18.2 39 18.2ZM19.6 9.4L38.9 9.4Q40.8 9.4 42.25 8.75Q43.7 8.1 44.55 6.9Q45.4 5.7 45.4 4.2Q45.4 1.6 43.75 0.3Q42.1 -1 39.7 -1L19.6 -1Q17.2 -1 15.6 0.45Q14 1.9 14 4.2Q14 6.5 15.55 7.95Q17.1 9.4 19.6 9.4ZM29.1 -26.7Q34.4 -26.7 37.05 -29.15Q39.7 -31.6 39.7 -36Q39.7 -40.4 37.05 -42.8Q34.4 -45.2 29.1 -45.2Q23.8 -45.2 21.15 -42.8Q18.5 -40.4 18.5 -36Q18.5 -33.1 19.65 -31Q20.8 -28.9 23.15 -27.8Q25.5 -26.7 29.1 -26.7ZM86.7 1.2Q78.3 1.2 72.7 -1.75Q67.1 -4.7 64.3 -10.8Q61.5 -16.9 61.5 -26.3Q61.5 -35.8 64.3 -41.85Q67.1 -47.9 72.7 -50.85Q78.3 -53.8 86.7 -53.8Q94.3 -53.8 99.45 -50.95Q104.6 -48.1 107.2 -42.2Q109.8 -36.3 109.8 -26.9L109.8 -23.3L74 -23.3Q74.2 -18.4 75.5 -15.05Q76.8 -11.7 79.55 -10.05Q82.3 -8.4 86.8 -8.4Q89.1 -8.4 91.1 -9Q93.1 -9.6 94.6 -10.85Q96.1 -12.1 96.95 -14Q97.8 -15.9 97.8 -18.4L109.8 -18.4Q109.8 -13.4 108.05 -9.7Q106.3 -6 103.15 -3.6Q100 -1.2 95.8 0Q91.6 1.2 86.7 1.2ZM74.2 -31.9L97.1 -31.9Q97.1 -35.2 96.35 -37.5Q95.6 -39.8 94.25 -41.3Q92.9 -42.8 91 -43.45Q89.1 -44.1 86.7 -44.1Q82.8 -44.1 80.15 -42.8Q77.5 -41.5 76.1 -38.8Q74.7 -36.1 74.2 -31.9ZM139.2 1.2Q133.5 1.2 129.2 -0.05Q124.9 -1.3 122 -3.5Q119.1 -5.7 117.65 -8.65Q116.2 -11.6 116.2 -15.1Q116.2 -15.6 116.25 -16Q116.3 -16.4 116.3 -16.6L128.3 -16.6Q128.3 -16.4 128.3 -16.2Q128.3 -16 128.3 -15.8Q128.4 -13.1 130 -11.45Q131.6 -9.8 134.2 -9.1Q136.8 -8.4 139.7 -8.4Q142.3 -8.4 144.65 -8.95Q147 -9.5 148.55 -10.75Q150.1 -12 150.1 -14Q150.1 -16.6 148.1 -18Q146.1 -19.4 142.85 -20.3Q139.6 -21.2 135.9 -22.2Q132.6 -23.1 129.3 -24.2Q126 -25.3 123.35 -27Q120.7 -28.7 119.05 -31.4Q117.4 -34.1 117.4 -38.1Q117.4 -42 119.1 -44.9Q120.8 -47.8 123.8 -49.75Q126.8 -51.7 130.9 -52.7Q135 -53.7 139.8 -53.7Q144.5 -53.7 148.35 -52.7Q152.2 -51.7 155.05 -49.85Q157.9 -48 159.45 -45.35Q161 -42.7 161 -39.5Q161 -38.8 160.95 -38.1Q160.9 -37.4 160.9 -37.3L149 -37.3L149 -38Q149 -39.9 147.85 -41.25Q146.7 -42.6 144.55 -43.4Q142.4 -44.2 139.2 -44.2Q136.8 -44.2 135 -43.8Q133.2 -43.4 132.05 -42.7Q130.9 -42 130.3 -41.1Q129.7 -40.2 129.7 -39.1Q129.7 -37.2 131.2 -36.1Q132.7 -35 135.25 -34.2Q137.8 -33.4 140.8 -32.5Q144.4 -31.5 148.2 -30.45Q152 -29.4 155.25 -27.8Q158.5 -26.2 160.5 -23.3Q162.5 -20.4 162.5 -15.6Q162.5 -11 160.75 -7.75Q159 -4.5 155.85 -2.55Q152.7 -0.6 148.45 0.3Q144.2 1.2 139.2 1.2ZM171.3 17.3L171.3 -52.6L181.4 -52.6L182.4 -45.6L183.1 -45.6Q185.7 -49.7 189.9 -51.75Q194.1 -53.8 199.2 -53.8Q205.7 -53.8 210.35 -50.9Q215 -48 217.55 -41.9Q220.1 -35.8 220.1 -26.2Q220.1 -16.8 217.5 -10.7Q214.9 -4.6 210.35 -1.7Q205.8 1.2 199.9 1.2Q196.3 1.2 193.3 0.4Q190.3 -0.4 188 -2.05Q185.7 -3.7 184.1 -6.1L183.5 -6.1L183.5 17.3ZM195.4 -9.3Q199.9 -9.3 202.55 -11.05Q205.2 -12.8 206.35 -16.4Q207.5 -20 207.5 -25.5L207.5 -26.9Q207.5 -32.5 206.35 -36.15Q205.2 -39.8 202.55 -41.55Q199.9 -43.3 195.4 -43.3Q191.3 -43.3 188.65 -41.4Q186 -39.5 184.75 -35.85Q183.5 -32.2 183.5 -26.9L183.5 -25.7Q183.5 -21.8 184.2 -18.75Q184.9 -15.7 186.35 -13.6Q187.8 -11.5 190.05 -10.4Q192.3 -9.3 195.4 -9.3ZM242.5 1.2Q240.3 1.2 237.45 0.65Q234.6 0.1 231.95 -1.4Q229.3 -2.9 227.6 -5.85Q225.9 -8.8 225.9 -13.6Q225.9 -19 228.3 -22.55Q230.7 -26.1 235.05 -28.15Q239.4 -30.2 245.45 -31.05Q251.5 -31.9 258.7 -31.9L258.7 -36.2Q258.7 -38.5 258 -40.3Q257.3 -42.1 255.45 -43.15Q253.6 -44.2 249.9 -44.2Q246.2 -44.2 244.1 -43.3Q242 -42.4 241.2 -41.1Q240.4 -39.8 240.4 -38.4L240.4 -37L228.6 -37Q228.5 -37.5 228.5 -38Q228.5 -38.5 228.5 -39.2Q228.5 -43.7 231.2 -47Q233.9 -50.3 238.7 -52.05Q243.5 -53.8 249.8 -53.8Q257 -53.8 261.65 -51.8Q266.3 -49.8 268.6 -46.1Q270.9 -42.4 270.9 -37.1L270.9 -12.3Q270.9 -10.4 272 -9.6Q273.1 -8.8 274.4 -8.8L277.6 -8.8L277.6 -0.4Q276.6 0 274.7 0.55Q272.8 1.1 270 1.1Q267.4 1.1 265.35 0.25Q263.3 -0.6 261.9 -2.2Q260.5 -3.8 259.9 -6L259.3 -6Q257.6 -3.9 255.25 -2.25Q252.9 -0.6 249.75 0.3Q246.6 1.2 242.5 1.2ZM246.2 -8.8Q249.2 -8.8 251.55 -9.7Q253.9 -10.6 255.45 -12.2Q257 -13.8 257.85 -16.1Q258.7 -18.4 258.7 -21.1L258.7 -23.5Q253.2 -23.5 248.55 -22.8Q243.9 -22.1 241.15 -20.2Q238.4 -18.3 238.4 -14.8Q238.4 -13 239.25 -11.65Q240.1 -10.3 241.85 -9.55Q243.6 -8.8 246.2 -8.8ZM283.1 0L283.1 -52.6L293.3 -52.6L294.3 -45.6L295 -45.6Q296.8 -48 299.25 -49.85Q301.7 -51.7 304.85 -52.75Q308 -53.8 311.8 -53.8Q316.8 -53.8 320.65 -52Q324.5 -50.2 326.7 -46.2Q328.9 -42.2 328.9 -35.5L328.9 0L316.6 0L316.6 -33.3Q316.6 -36.1 315.95 -37.95Q315.3 -39.8 314.05 -40.95Q312.8 -42.1 311 -42.6Q309.2 -43.1 307 -43.1Q303.7 -43.1 301.05 -41.5Q298.4 -39.9 296.85 -37.1Q295.3 -34.3 295.3 -30.6L295.3 0ZM340 0L340 -52.6L350.2 -52.6L351.2 -45.6L351.9 -45.6Q353.7 -48 356.15 -49.85Q358.6 -51.7 361.75 -52.75Q364.9 -53.8 368.7 -53.8Q373.7 -53.8 377.55 -52Q381.4 -50.2 383.6 -46.2Q385.8 -42.2 385.8 -35.5L385.8 0L373.5 0L373.5 -33.3Q373.5 -36.1 372.85 -37.95Q372.2 -39.8 370.95 -40.95Q369.7 -42.1 367.9 -42.6Q366.1 -43.1 363.9 -43.1Q360.6 -43.1 357.95 -41.5Q355.3 -39.9 353.75 -37.1Q352.2 -34.3 352.2 -30.6L352.2 0Z";

export const LOCKUP_VIEWBOX = "0 0 506 92";
export const LOCKUP_MARK_TRANSFORM = "translate(-10.45 -9.45) scale(1.7414)";
export const LOCKUP_WORDMARK_TRANSFORM = "translate(118 71.5)";

export function markSvg(color = "currentColor"): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${MARK_VIEWBOX}"><path d="${MARK_PATH}" fill="${color}"/></svg>`;
}

export function lockupSvg(color = "currentColor"): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${LOCKUP_VIEWBOX}"><path d="${MARK_PATH}" transform="${LOCKUP_MARK_TRANSFORM}" fill="${color}"/><path d="${WORDMARK_PATH}" transform="${LOCKUP_WORDMARK_TRANSFORM}" fill="${color}"/></svg>`;
}

/** Browser favicon: black mark on a white rounded tile so it stays crisp in light and dark tab strips. */
export function faviconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#ffffff"/><path d="${MARK_PATH}" transform="translate(6.4 6.4) scale(0.8)" fill="#0a0a0a"/></svg>\n`;
}

/**
 * The PR comment's buttons and status icons, served from `/badges/<name>.svg` (src/server/comment.ts).
 * A button has a `-dark` twin that GitHub shows in its dark theme. Text in the buttons uses the
 * reader's system font; `textLength` keeps it inside the button whatever font that is.
 */
const FONT = 'font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif" font-size="13" font-weight="600"';

function button(width: number, label: string, fill: string, stroke: string, text: string, icon: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="28" viewBox="0 0 ${width} 28"><title>${label}</title><rect x=".5" y=".5" width="${width - 1}" height="27" rx="6" fill="${fill}" stroke="${stroke}"/>${icon}<text x="32" y="18.5" ${FONT} fill="${text}" textLength="${width - 44}" lengthAdjust="spacing">${label}</text></svg>\n`;
}

const badgeMark = (color: string) => `<path d="${MARK_PATH}" transform="translate(10 6) scale(0.25)" fill="${color}"/>`;
const play = (color: string) => `<path d="M13 8.5v11l9-5.5z" fill="${color}"/>`;

function statusIcon(color: string, glyph: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="10" fill="${color}"/>${glyph}</svg>\n`;
}

const stroke = (d: string) => `<path d="${d}" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`;

/**
 * The app's indigo (web/src/index.css `--primary`) in each GitHub theme: a filled button to open the run,
 * outlined ones for the videos, as gespann.app draws the comment. Text is 7:1 or more on the fill and on
 * GitHub's own page colours (#ffffff, #0d1117). The status icons keep GitHub's colours, which read on both.
 */
const INDIGO = { light: { fill: "#3a27e8", text: "#ffffff" }, dark: { fill: "#a597ff", text: "#0c0b1c" } } as const;

export function commentBadges(): Record<string, string> {
  const video = (label: string, width: number) => ({
    light: button(width, label, "none", INDIGO.light.fill, INDIGO.light.fill, play(INDIGO.light.fill)),
    dark: button(width, label, "none", INDIGO.dark.fill, INDIGO.dark.fill, play(INDIGO.dark.fill)),
  });
  const change = video("Watch the change", 156);
  const recording = video("Watch recording", 148);
  return {
    view: button(142, "View in gespann", INDIGO.light.fill, INDIGO.light.fill, INDIGO.light.text, badgeMark(INDIGO.light.text)),
    "view-dark": button(142, "View in gespann", INDIGO.dark.fill, INDIGO.dark.fill, INDIGO.dark.text, badgeMark(INDIGO.dark.text)),
    change: change.light,
    "change-dark": change.dark,
    recording: recording.light,
    "recording-dark": recording.dark,
    pass: statusIcon("#1a7f37", stroke("M6 10.5l2.7 2.7L14.2 7.5")),
    fail: statusIcon("#cf222e", stroke("M7 7l6 6M13 7l-6 6")),
    blocked: statusIcon("#bf8700", stroke("M6.5 10h7")),
    skip: statusIcon("#6e7781", stroke("M7 6.5l4 3.5-4 3.5M12.5 6.5v7")),
    same: statusIcon("#6e7781", stroke("M6.5 8h7M6.5 12h7")),
    // gespann stopped before a verdict: a hollow, broken ring, so it never reads as a failed PR.
    untested: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8.5" fill="none" stroke="#8c959f" stroke-width="3" stroke-dasharray="4.45 2.22"/></svg>\n`,
  };
}
