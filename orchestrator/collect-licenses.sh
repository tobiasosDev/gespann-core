#!/bin/sh
# Run in the orchestrator crate after cargo build, with the same target and features.
set -eu

mkdir -p "$1"
output=$(cd "$1" && pwd)
registry="${CARGO_HOME:-$HOME/.cargo}/registry/src"
tree=$(cargo tree --locked --edges normal,build --prefix none --format '{p}')
printf '%s\n' "$tree" | cut -d ' ' -f1,2 | sort -u |
  while read -r crate version; do
    [ "$crate" != gespann-orchestrator ] || continue
    set -- "$registry"/*/"$crate-${version#v}"
    if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
      echo "Cannot locate sources for $crate $version" >&2
      exit 1
    fi
    dir="$output/$crate-${version#v}"
    mkdir -p "$dir"
    (
      cd "$1"
      # Preserve paths for vendored code whose license differs from the crate's.
      find . -type f \( -iname 'license*' -o -iname 'licence*' -o -iname 'copying*' \
        -o -iname 'copyright*' -o -iname 'notice*' -o -iname 'unlicense*' \) \
        -exec cp --parents -t "$dir" {} +
    )
    # Some crates declare their terms in the manifest and use an upstream license.
    cp "$1/Cargo.toml" "$dir/"
  done
