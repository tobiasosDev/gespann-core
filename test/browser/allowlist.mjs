export function parseAllowlist(source) {
  const entries = source.trimEnd().split(/\r?\n/).filter(Boolean);
  const marker = /^# allow-a11y-exemption: \S/.test(entries[0] ?? "") ? entries.shift() : undefined;
  return { entries, marker };
}
