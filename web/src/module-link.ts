/** A link a server module puts on the Settings page, if it is safe to open: https: or mailto: only, never javascript: or data:. */
export function moduleLink(href: string | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return u.protocol === "https:" || u.protocol === "mailto:" ? u.href : null;
  } catch {
    return null;
  }
}
