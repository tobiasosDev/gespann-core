#!/usr/bin/env bash
set -euo pipefail
marker=.git/fixture-fail-repair-restore
if [[ $# == 5 && "$1" == checkout && "$2" == --quiet && "$3" == --force &&
      "$4" == --detach && "$5" =~ ^[a-f0-9]{40}$ && -f "$marker" ]] && rm "$marker"; then
  printf '%s\n' 'Fixture rejected the merged checkout after repair' >&2
  exit 1
fi
exec /usr/bin/git "$@"
