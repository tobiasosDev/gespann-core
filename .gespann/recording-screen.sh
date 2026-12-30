#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  ssh)
    install -d -m 0755 /run/fixture-ssh
    ssh-keygen -q -t ed25519 -N '' -f /run/fixture-ssh/host
    printf '%s\n' "$SSH_AUTHORIZED_KEY" > /run/fixture-ssh/authorized_keys
    bash /acceptance/git-https-fixture.sh &
    git_server=$!
    # A real, distinguishable host display. The built-in SSH provider starts each
    # sandbox's own Xvfb and the production shell prelude selects its DISPLAY.
    # Give the default private display room around the batch viewport. Keep explicit sizes.
    if grep -q 'function findPage(' /app/dist/verify/batch.js 2>/dev/null; then
      cat > /opt/fixture/bin/Xvfb <<'SCRIPT'
#!/bin/bash
exec /usr/bin/Xvfb "${@/#1440x900x24/1920x1080x24}"
SCRIPT
      chmod +x /opt/fixture/bin/Xvfb
    fi
    Xvfb :99 -screen 0 800x600x24 -nolisten tcp &
    for ((attempt=0; attempt<100; attempt++)); do
      if DISPLAY=:99 xdpyinfo >/dev/null 2>&1; then break; fi
      sleep 0.1
    done
    DISPLAY=:99 xdpyinfo >/dev/null
    runuser -u node -- env DISPLAY=:99 xmessage -center 'Shared SSH host display' &
    cat > /run/fixture-ssh/sshd_config <<'CONFIG'
ListenAddress 127.0.0.1
HostKey /run/fixture-ssh/host
AuthorizedKeysFile /run/fixture-ssh/authorized_keys
AuthenticationMethods publickey
PermitRootLogin no
AllowUsers node
DisableForwarding yes
CONFIG
    if [[ "${ACCEPTANCE_REDIS:-0}" == 1 ]]; then
      install -d /opt/fixture/redis-bin
      ln -s /acceptance/fixture-redis-docker.mjs /opt/fixture/redis-bin/docker
    fi
    {
      fixture_path=/opt/fixture/bin:/usr/local/bin:/usr/bin:/bin
      if [[ "${ACCEPTANCE_REDIS:-0}" == 1 ]]; then fixture_path=/opt/fixture/redis-bin:$fixture_path; fi
      printf '%s' 'SetEnv DISPLAY=:99 ACCEPTANCE_CAPTURE_PROFILE=ssh ACCEPTANCE_STATE_DIR=/fixture-state GIT_CONFIG_GLOBAL=/fixture-state/fixture.gitconfig GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0 NPM_CONFIG_CACHE=/opt/fixture/npm-cache NPM_CONFIG_OFFLINE=true PATH='
      printf '%s' "$fixture_path"
      for flag in ACCEPTANCE_DATA_REPAIR ACCEPTANCE_REPAIR_RETEST ACCEPTANCE_DEFERRED_REPAIR ACCEPTANCE_RECORDING ACCEPTANCE_SCREENSHOT_GALLERY ACCEPTANCE_COMMIT_APPROVAL ACCEPTANCE_PRE_EXISTING; do
        if [[ "${!flag:-0}" == 1 ]]; then printf ' %s=1' "$flag"; fi
      done
      printf '\n'
    } >> /run/fixture-ssh/sshd_config
    /usr/sbin/sshd -t -f /run/fixture-ssh/sshd_config
    /usr/sbin/sshd -D -e -f /run/fixture-ssh/sshd_config &
    for ((attempt=0; attempt<100; attempt++)); do
      if ssh-keyscan -T 1 -t ed25519 127.0.0.1 >/dev/null 2>&1; then
        if ! curl --silent --max-time 1 --output /dev/null https://github.com/; then
          kill -0 "$git_server" || exit 1
          sleep 0.1
          continue
        fi
        touch /run/fixture-ssh/ready
        wait -n
        exit
      fi
      sleep 0.1
    done
    exit 1
    ;;
  remote)
    bash /acceptance/git-https-fixture.sh &
    git_server=$!
    for ((attempt=0; attempt<100; attempt++)); do
      if curl --silent --max-time 1 --output /dev/null https://github.com/; then
        runuser -u node -- node /acceptance/supervise.mjs &
        wait -n
        exit
      fi
      kill -0 "$git_server" || exit 1
      sleep 0.1
    done
    exit 1
    ;;
  docker)
    if [[ -f /app/dist/verify/proxy.js ]]; then
      # Each built-in Docker sandbox has its own loopback namespace.
      node --input-type=module -e 'import { startQuoteProvider } from "/acceptance/fixture-quote.mjs"; await startQuoteProvider();' &
      Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp &
      wait -n
      exit
    fi
    exec Xvfb "$DISPLAY" -screen 0 1440x900x24 -nolisten tcp
    ;;
esac
