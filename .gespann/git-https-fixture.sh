#!/usr/bin/env bash
# Run in the fixture sandbox host only. Git uses the host's standard CA store.
set -euo pipefail
install -d -m 0700 /run/fixture-git
if [[ ! -s /run/fixture-git/cert.pem ]]; then
  umask 077
  openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 1     -subj /CN=github.com -addext 'subjectAltName=DNS:github.com'     -keyout /run/fixture-git/key.pem -out /run/fixture-git/cert.pem >/dev/null 2>&1
  install -m 0644 /run/fixture-git/cert.pem /usr/local/share/ca-certificates/gespann-fixture-git.crt
  # Debian's Git uses this system CA bundle. Add one trust anchor without rebuilding its symlink tree.
  cat /usr/local/share/ca-certificates/gespann-fixture-git.crt >> /etc/ssl/certs/ca-certificates.crt
fi
exec node /acceptance/git-https-fixture.mjs
