#!/bin/sh
set -eu
cd /opt/gespann-tools
arch=$(node -p process.arch)
root=${PLAYWRIGHT_BROWSERS_PATH:?}
node node_modules/playwright/cli.js install-deps chromium
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
node node_modules/playwright/cli.js install --dry-run chromium > "$tmp/expected"
installed=0
while read -r platform dir digest url; do
    [ "$platform" = "$arch" ] || continue
    grep -Fq "/$dir" "$tmp/expected"
    grep -Fq "$url" "$tmp/expected"
    curl --proto '=https' --proto-redir '=https' --fail --location --retry 2 "$url" -o "$tmp/browser.zip"
    printf '%s  %s\n' "$digest" "$tmp/browser.zip" | sha256sum -c -
    mkdir -p "$root/$dir"
    unzip -q "$tmp/browser.zip" -d "$root/$dir"
    touch "$root/$dir/INSTALLATION_COMPLETE"
    installed=$((installed + 1))
done < browser-archives.txt
[ "$installed" = 3 ]
